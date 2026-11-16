import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getVideoEnvironment } from './video-environment.mjs';
import { DEFAULT_TTS_VOICE, ecnuSpeech, isTtsVoice, ttsVoiceLabel } from './speech.mjs';

// 讲解视频的渲染管线：LaTeX 出画面 → pdftoppm 出帧 → 系统语音配音 → ffmpeg 按音长铺帧合成。
// 全流程只接受结构化输入（标题、要点、旁白），不执行模型拼出来的命令。

const beamerRoot = fileURLToPath(new URL('../skills/textbook-to-ppt/assets/beamer/', import.meta.url));
const FRAME_WIDTH = 1280;
const TAIL_SECONDS = 0.8;
const MIN_SECONDS = 2.5;
const MAX_SEGMENTS = 12;
const MAX_BULLETS = 6;

class RenderError extends Error { }

function run(command, args, options = {}) {
    const { signal, timeout = 180000, cwd } = options;
    return new Promise((resolvePromise, reject) => {
        if (signal?.aborted) { reject(new RenderError('渲染已取消。')); return; }
        const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (error) reject(error); else resolvePromise(value);
        };
        const onAbort = () => child.kill();
        const timer = setTimeout(() => { child.kill(); finish(new RenderError(`${basename(command)} 执行超时，已中止。`)); }, timeout);
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', error => finish(new RenderError(`${basename(command)} 无法启动：${error.message}`)));
        child.on('close', (code) => {
            if (code === 0) finish(null, { stdout, stderr });
            else finish(new RenderError(`${basename(command)} 执行失败（退出代码 ${code}）。${tailOf(stderr || stdout)}`));
        });
    });
}

// TeX 日志末尾才是真正的错误原因，前面几百行都是加载过程。
function tailOf(text, lines = 12) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return '';
    return trimmed.split(/\r?\n/).slice(-lines).join('\n');
}

const LATEX_ESCAPES = {
    '\\': '\\textbackslash{}', '&': '\\&', '%': '\\%', '$': '\\$', '#': '\\#',
    '_': '\\_', '{': '\\{', '}': '\\}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}',
};

function escapeLatex(text) {
    return String(text ?? '').replace(/[\\&%$#_{}~^]/g, character => LATEX_ESCAPES[character]);
}

// 幻灯片正文允许写 $...$ 公式：数学段原样保留，其余部分转义，避免 a_1 之类把编译打挂。
function latexSafe(text) {
    return String(text ?? '')
        .split(/(\$\$[\s\S]*?\$\$|\$[^$]*\$)/g)
        .map((part, index) => (index % 2 === 1 ? part : escapeLatex(part)))
        .join('');
}

// 旁白要念出来，公式和 LaTeX 命令必须先处理掉，否则会念成 "x 上标 2"。
function speechText(text) {
    const cleaned = String(text ?? '')
        .replace(/\$\$[\s\S]*?\$\$/g, ' ')
        .replace(/\$[^$]*\$/g, ' ')
        .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?(\{[^{}]*\})?/g, ' ')
        .replace(/[{}$\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned || String(text ?? '').trim();
}

function sanitizeSegments(segments) {
    if (!Array.isArray(segments) || !segments.length) throw new RenderError('分镜不能为空。');
    if (segments.length > MAX_SEGMENTS) throw new RenderError(`分镜最多 ${MAX_SEGMENTS} 段，请合并相邻内容。`);
    return segments.map((segment, index) => {
        const narration = speechText(segment?.narration);
        if (!narration) throw new RenderError(`第 ${index + 1} 段缺少旁白。`);
        if (narration.length > 900) throw new RenderError(`第 ${index + 1} 段旁白过长，请拆成两段（每段 60–150 字最自然）。`);
        return {
            title: String(segment?.title ?? '').trim() || `第 ${index + 1} 部分`,
            bullets: (Array.isArray(segment?.bullets) ? segment.bullets : [])
                .map(item => String(item ?? '').trim()).filter(Boolean).slice(0, MAX_BULLETS),
            narration,
        };
    });
}

// 折行交给 LaTeX：手工按宽度切会把 $...$ 公式切成两半，latexSafe 逐行处理时
// 会把它当成普通文本转义，公式就变成一串 \textbackslash{}。
function itemLine(bullet) {
    return `  \\item ${latexSafe(bullet)}`;
}

function buildSource(title, segments) {
    const frames = segments.map(segment => {
        const body = segment.bullets.length
            ? `\\begin{itemize}\\setlength{\\itemsep}{10pt}\n${segment.bullets.map(itemLine).join('\n')}\n\\end{itemize}`
            : '';
        // [t] 让正文从标题下方开始；默认垂直居中会在标题和要点之间留出一大片空白。
        return `\\begin{frame}[t]{${latexSafe(segment.title)}}\n${body}\n\\end{frame}`;
    });
    return `\\documentclass[aspectratio=169,11pt]{beamer}
\\input{preamble.tex}
\\title{${latexSafe(title)}}
\\begin{document}
${frames.join('\n\n')}
\\end{document}
`;
}

// ── 字幕 ─────────────────────────────────────────────────────────────
// 字幕按中文标点断句：一句话一行读得完，整段旁白铺一整屏反而没人看。
// 单条超过 CUE_CHARS 个字再按逗号拆，保证换行后仍然好读。
const CUE_CHARS = 34;

function splitCues(text) {
    const sentences = String(text ?? '').match(/[^。！？；!?;]+[。！？；!?;]?/g) || [];
    const cues = [];
    for (const sentence of sentences) {
        const clean = sentence.trim();
        if (!clean) continue;
        if (clean.length <= CUE_CHARS) { cues.push(clean); continue; }
        const pieces = clean.match(/[^，,、：:]+[，,、：:]?/g) || [clean];
        let buffer = '';
        for (const piece of pieces) {
            if (buffer && (buffer + piece).length > CUE_CHARS) { cues.push(buffer.trim()); buffer = piece; }
            else buffer += piece;
        }
        if (buffer.trim()) cues.push(buffer.trim());
    }
    if (cues.length) return cues;
    // 没有标点时只能硬切成等长片段，总比整段糊在屏幕上强。
    const fallback = String(text ?? '').trim();
    const chunks = [];
    for (let index = 0; index < fallback.length; index += CUE_CHARS) chunks.push(fallback.slice(index, index + CUE_CHARS));
    return chunks;
}

// 时间分配按“读起来多久”折算：汉字 1，拉丁字母与数字半价，标点只占停顿。
function cueWeight(text) {
    let weight = 0;
    for (const character of text) {
        if (/\s/.test(character)) continue;
        if (/[，。、；：！？,.;:!?]/.test(character)) weight += 0.4;
        else if (/[0-9A-Za-z]/.test(character)) weight += 0.55;
        else weight += 1;
    }
    return Math.max(weight, 0.4);
}

function srtTime(seconds) {
    const ms = Math.max(0, Math.round(seconds * 1000));
    const pad = (value, size) => String(value).padStart(size, '0');
    return `${pad(Math.floor(ms / 3600000), 2)}:${pad(Math.floor((ms % 3600000) / 60000), 2)}:`
        + `${pad(Math.floor((ms % 60000) / 1000), 2)},${pad(ms % 1000, 3)}`;
}

// ASS 的时间用厘秒，边框、字号也由脚本自己定，比让 ffmpeg 从 SRT 猜要稳。
function assTime(seconds) {
    const cs = Math.max(0, Math.round(seconds * 100));
    const pad = (value, size) => String(value).padStart(size, '0');
    return `${Math.floor(cs / 360000)}:${pad(Math.floor((cs % 360000) / 6000), 2)}:${pad(Math.floor((cs % 6000) / 100), 2)}`
        + `.${pad(cs % 100, 2)}`;
}

// 把一段旁白按时长切成若干条字幕，返回 { start, end, text } 列表。
function cueTimeline(text, startAt, duration) {
    const cues = splitCues(text);
    const weights = cues.map(cueWeight);
    const sum = weights.reduce((total, weight) => total + weight, 0) || 1;
    const endAt = startAt + duration;
    let cursor = startAt;
    return cues.map((cue, index) => {
        // 末条吃掉剩余时间，避免累计误差让最后一句提前消失。
        const end = index === cues.length - 1 ? endAt : Math.min(cursor + duration * (weights[index] / sum), endAt);
        const item = { start: cursor, end: Math.max(end, cursor + 0.6), text: cue };
        cursor = item.end;
        return item;
    });
}

function buildSrt(items) {
    return items.map((item, index) =>
        `${index + 1}\n${srtTime(item.start)} --> ${srtTime(item.end)}\n${item.text}\n`).join('\n');
}

// 烧录用 ASS：显式写死 1280×720 画布，字号才和实际像素对得上。
const ASS_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: ${FRAME_WIDTH}
PlayResY: 720
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Lecture,Microsoft YaHei,31,&H00FFFFFF,&H00FFFFFF,&H00101010,&H64000000,0,0,0,0,100,100,0.4,0,1,2.4,1,2,60,60,44,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

function buildAss(items) {
    const events = items.map(item => {
        const text = item.text.replace(/[{}]/g, '').replace(/\r?\n/g, '\\N');
        return `Dialogue: 0,${assTime(item.start)},${assTime(item.end)},Lecture,,0,0,0,,${text}`;
    });
    return `${ASS_HEADER}${events.join('\n')}\n`;
}

// WAV 头足够算时长；机器上没有 ffprobe 时靠它兜底，避免多一个硬依赖。
async function wavDuration(path) {
    const buffer = await readFile(path);
    if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF') return 0;
    let offset = 12;
    let byteRate = 0;
    while (offset + 8 <= buffer.length) {
        const id = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        if (id === 'fmt ' && offset + 20 <= buffer.length) byteRate = buffer.readUInt32LE(offset + 16);
        if (id === 'data') return byteRate ? size / byteRate : 0;
        offset += 8 + size + (size % 2);
    }
    return 0;
}

async function audioDuration(ffprobe, path, cwd) {
    if (ffprobe) {
        try {
            const { stdout } = await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1', basename(path)], { cwd, timeout: 30000 });
            const value = Number.parseFloat(stdout.trim());
            if (Number.isFinite(value) && value > 0) return value;
        } catch { /* 退回 WAV 头解析。 */ }
    }
    return wavDuration(path);
}

const SPEECH_SCRIPT = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Speech',
    '$text = [System.IO.File]::ReadAllText($args[0], [System.Text.Encoding]::UTF8)',
    '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    'if ($args[2]) { try { $synth.SelectVoice($args[2]) } catch { } }',
    '$synth.Rate = [int]$args[3]',
    '$synth.SetOutputToWaveFile($args[1])',
    '$synth.Speak($text)',
    '$synth.Dispose()',
].join('\n');

async function speak(environment, workDir, index, text, options, signal) {
    const { voice = DEFAULT_TTS_VOICE, speed = 1 } = options;
    // ChatECNU 音色明显比系统语音自然，优先用；网络或额度问题再退回本机语音。
    if (environment.tts === 'ecnu') {
        try {
            const result = await ecnuSpeech({ text, outPath: join(workDir, `narration-${index}.mp3`), voice, speed, signal });
            return { path: result.path, provider: 'ecnu', voice: result.voice };
        } catch (error) {
            if (signal?.aborted) throw error;
            options.onFallback?.(error.message);
        }
    }
    const textPath = join(workDir, `narration-${index}.txt`);
    const audioPath = join(workDir, `narration-${index}.wav`);
    await writeFile(textPath, text, 'utf8');
    const scriptPath = join(workDir, 'speak.ps1');
    await writeFile(scriptPath, SPEECH_SCRIPT, 'latin1');
    await run(environment.shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', scriptPath, textPath, audioPath, environment.voice, '-1'], { signal, timeout: 120000 });
    return { path: audioPath, provider: 'system', voice: environment.voice };
}

function slugify(title) {
    const cleaned = String(title || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, '-').replace(/^-+|-+$/g, '');
    return (cleaned || 'lecture').slice(0, 48);
}

export async function renderLectureVideo({ title, segments, themeId = 'navy', voice = DEFAULT_TTS_VOICE, speed = 1, subtitles = 'burn', outputsDir, signal, onProgress }) {
    const report = (message) => onProgress?.(message);
    const environment = await getVideoEnvironment();
    if (!environment.ready) throw new RenderError(environment.message);

    const safeTitle = String(title || '').trim() || '教材讲解';
    const storyboard = sanitizeSegments(segments);
    const theme = ['navy', 'ivory', 'banner'].includes(themeId) ? themeId : 'navy';
    const subtitleMode = ['burn', 'file', 'none'].includes(subtitles) ? subtitles : 'burn';
    // 这个 ffmpeg 没编译 libass 时烧不了字幕，降级成只出 SRT，别让整片渲染白跑。
    const canBurn = subtitleMode === 'burn' && environment.libass;
    if (subtitleMode === 'burn' && !environment.libass) {
        report('当前 ffmpeg 不支持字幕烧录，改为生成独立的字幕文件。');
    }
    const narrationSpeed = Number.isFinite(speed) ? Math.min(Math.max(speed, 0.7), 1.3) : 1;
    const requestedVoice = isTtsVoice(voice) ? voice : DEFAULT_TTS_VOICE;
    const stamp = Date.now().toString(36);
    const workDir = resolve(outputsDir, '.build', `video-${stamp}`);
    await mkdir(workDir, { recursive: true });

    try {
        report(`正在排版 ${storyboard.length} 页画面…`);
        await copyFile(join(beamerRoot, 'preamble.tex'), join(workDir, 'preamble.tex'));
        await copyFile(join(beamerRoot, 'themes', `${theme}.tex`), join(workDir, 'theme.tex'));
        await writeFile(join(workDir, 'main.tex'), buildSource(safeTitle, storyboard), 'utf8');
        // 外部程序一律用相对文件名 + cwd 调用：MiKTeX 在含中文的绝对路径上会找不到输入文件
        // （课程数据目录就在 %APPDATA%\VeryMath 下，用户名常带中文）。
        await run(environment.engine, ['-interaction=nonstopmode', '-halt-on-error', '-output-directory', '.', 'main.tex'],
            { cwd: workDir, signal, timeout: 180000 });

        report('正在把页面转成画面帧…');
        // 转帧必须用能解析 Adobe-GB1 CMap 的程序：ctex/fandol 嵌的是 CID-keyed CFF 字体，
        // poppler 缺少 poppler-data 时会把中文整片渲染成空白，画面看着像“标题丢了”。
        const rasterizer = environment.rasterizer;
        if (rasterizer?.kind === 'ghostscript') {
            // gs 不接受把分辨率拆成两个参数，必须写成 -r200。
            await run(rasterizer.command, ['-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=png16m',
                '-dTextAlphaBits=4', '-dGraphicsAlphaBits=4', '-r200', '-sOutputFile=frame-%d.png', 'main.pdf'],
                { cwd: workDir, signal, timeout: 120000 });
        } else {
            await run(rasterizer.command, ['-png', '-r', '200', 'main.pdf', 'frame'],
                { cwd: workDir, signal, timeout: 120000 });
        }
        const frames = (await readdir(workDir)).filter(name => /^frame-\d+\.png$/.test(name))
            .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
        if (frames.length !== storyboard.length) {
            throw new RenderError(`画面帧数量（${frames.length}）与分镜（${storyboard.length}）不一致，请检查 LaTeX 内容。`);
        }

        const parts = [];
        let total = 0;
        let voiceUsed = '';
        let ttsProvider = '';
        const filmSubtitles = [];
        for (let index = 0; index < storyboard.length; index += 1) {
            const segment = storyboard[index];
            report(`正在配音并合成第 ${index + 1}/${storyboard.length} 段：${segment.title}`);
            const audio = await speak(environment, workDir, index + 1, segment.narration,
                {
                    voice: requestedVoice, speed: narrationSpeed,
                    onFallback: message => report(`在线配音不可用，改用本机语音：${message}`)
                }, signal);
            voiceUsed = audio.provider === 'ecnu' ? `ChatECNU ${ttsVoiceLabel(audio.voice)}` : audio.voice;
            ttsProvider = audio.provider;
            const duration = Math.max(await audioDuration(environment.ffprobe, audio.path, workDir), MIN_SECONDS);
            const partName = `part-${index + 1}.mp4`;

            // 每段单独烧自己的字幕：段内从 0 开始计时，concat 时还能直接 -c copy，
            // 不必为字幕再整片重编码一次。
            const filters = [`scale=${FRAME_WIDTH}:-2`, 'format=yuv420p'];
            if (subtitleMode !== 'none') {
                const cues = cueTimeline(segment.narration, 0, duration);
                filmSubtitles.push(...cueTimeline(segment.narration, total, duration));
                if (canBurn) {
                    const subtitleName = `sub-${index + 1}.ass`;
                    await writeFile(join(workDir, subtitleName), buildAss(cues), 'utf8');
                    filters.push(`ass=${subtitleName}`);
                }
            }

            await run(environment.ffmpeg, ['-y', '-loop', '1', '-framerate', '30', '-i', frames[index],
                '-i', basename(audio.path),
                '-af', `apad=pad_dur=${TAIL_SECONDS}`,
                '-vf', filters.join(','),
                '-t', (duration + TAIL_SECONDS).toFixed(2),
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-r', '30',
                '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2',
                '-movflags', '+faststart', partName], { cwd: workDir, signal, timeout: 240000 });
            parts.push(partName);
            total += duration + TAIL_SECONDS;
        }

        report('正在合并成完整视频…');
        const listPath = join(workDir, 'parts.txt');
        await writeFile(listPath, parts.map(part => `file '${part}'`).join('\n'), 'utf8');
        const merged = join(workDir, 'lecture.mp4');
        await run(environment.ffmpeg, ['-y', '-f', 'concat', '-safe', '0', '-i', 'parts.txt', '-c', 'copy',
            '-movflags', '+faststart', 'lecture.mp4'], { cwd: workDir, signal, timeout: 240000 });

        const filename = `${slugify(safeTitle)}-${stamp}.mp4`;
        await mkdir(resolve(outputsDir, 'videos'), { recursive: true });
        const target = resolve(outputsDir, 'videos', filename);
        await copyFile(merged, target);

        // 烧进画面的字幕无法关闭，所以同时留一份 SRT：换播放器、做剪辑、重新配音都用得上。
        let subtitlePath = '';
        if (subtitleMode !== 'none' && filmSubtitles.length) {
            const srtName = `${slugify(safeTitle)}-${stamp}.srt`;
            await writeFile(resolve(outputsDir, 'videos', srtName), buildSrt(filmSubtitles), 'utf8');
            subtitlePath = `videos/${srtName}`;
        }

        // 中间帧和配音已经进了 mp4，留在 .build 里只会拖慢课程备份。
        await Promise.all([...frames.map(name => rm(join(workDir, name), { force: true })),
        ...storyboard.flatMap((_, index) => [rm(join(workDir, `narration-${index + 1}.wav`), { force: true }),
        rm(join(workDir, `narration-${index + 1}.mp3`), { force: true }),
        rm(join(workDir, `narration-${index + 1}.txt`), { force: true })])]);

        return {
            relativePath: `videos/${filename}`,
            absolutePath: target,
            seconds: Math.round(total),
            segments: storyboard.length,
            theme,
            voice: voiceUsed,
            tts: ttsProvider,
            subtitles: canBurn ? 'burn' : subtitleMode === 'none' ? 'none' : 'file',
            subtitlePath,
            workDir,
        };
    } catch (error) {
        const log = join(workDir, 'main.log');
        const logText = await readFile(log, 'utf8').catch(() => '');
        const reason = logText ? `\n${tailOf(logText, 16)}` : '';
        throw new RenderError(`${error.message}${reason}`);
    }
}
