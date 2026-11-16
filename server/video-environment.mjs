import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getLatexEnvironment } from './latex-environment.mjs';
import { resolveEcnuKey } from './ecnu-key.mjs';
import { DEFAULT_TTS_VOICE, TTS_VOICES } from './speech.mjs';

const execute = promisify(execFile);

// 讲解视频的依赖分三类：画面（XeLaTeX → PDF → PNG）、声音（Windows 语音或 edge-tts）、合成（ffmpeg）。
// 缺任何一项都只影响视频 Skill，不影响其他功能，所以这里只做探测，不做阻断。

async function executable(name, directories) {
    const suffixes = process.platform === 'win32' ? ['.exe', ''] : ['', '.exe'];
    for (const directory of directories) {
        for (const suffix of suffixes) {
            const path = join(directory, `${name}${suffix}`);
            try { await access(path, constants.X_OK); return path; } catch { /* 检查下一个位置。 */ }
        }
    }
    return '';
}

function searchDirectories() {
    return [...new Set([...(process.env.PATH || '').split(delimiter).filter(Boolean)])];
}

export function powershellPath() {
    if (process.platform !== 'win32') return '';
    const root = process.env.SystemRoot || 'C:\\Windows';
    return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// 系统语音列表只在启动时问一次；查询本身约 300ms，没必要每次渲染都跑。
let voiceCache;
async function systemVoices(shell) {
    if (voiceCache) return voiceCache;
    if (!shell) return (voiceCache = []);
    const script = [
        '$ErrorActionPreference = "Stop"',
        'Add-Type -AssemblyName System.Speech',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
        '$s.GetInstalledVoices() | ForEach-Object { $i = $_.VoiceInfo; "$($i.Name)|$($i.Culture.Name)" }',
        '$s.Dispose()',
    ].join('; ');
    try {
        const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
            { timeout: 20000, windowsHide: true, encoding: 'utf8' });
        voiceCache = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((line) => {
            const [name, culture = ''] = line.split('|');
            return { name, culture };
        });
    } catch {
        voiceCache = [];
    }
    return voiceCache;
}

// 优先成年女声：讲解视频里童声（Yaoyao/Kangkang）听起来会偏离教学语气。
const VOICE_PREFERENCE = ['Microsoft Huihui Desktop', 'Microsoft Huihui', 'Microsoft Yaoyao', 'Microsoft Kangkang'];

// ctex/fandol 嵌的是 CID-keyed CFF 字体，转帧程序必须能查 Adobe-GB1 CMap。
// Ghostscript 自带 CMap 资源；poppler（pdftoppm）需要额外的 poppler-data，
// 缺它时中文会被整页渲染成空白，而且不报错，因此 Ghostscript 优先。
const GHOSTSCRIPT_NAMES = process.platform === 'win32'
    ? ['gswin64c', 'gswin32c', 'mgs', 'gs']
    : ['gs', 'gsc'];

async function findRasterizer(directories) {
    for (const name of GHOSTSCRIPT_NAMES) {
        const command = await executable(name, directories);
        if (command) return { command, kind: 'ghostscript' };
    }
    const command = await executable('pdftoppm', directories);
    return command ? { command, kind: 'poppler' } : { command: '', kind: '' };
}

let cached;
let checkedAt = 0;
let pending;

// 烧字幕要用 libass（ffmpeg 的 ass / subtitles 滤镜）。gpl 版一般都有，
// 但精简构建可能被裁掉，所以先问一句，缺了就只输出 SRT 而不是让整片渲染失败。
async function hasSubtitleFilter(ffmpeg) {
    if (!ffmpeg) return false;
    try {
        const { stdout } = await execute(ffmpeg, ['-hide_banner', '-filters'], { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
        return /^\s*\S+\s+(?:ass|subtitles)\s+V->V/m.test(stdout);
    } catch {
        return false;
    }
}

async function inspect() {
    const directories = searchDirectories();
    const shell = powershellPath();
    const [ffmpeg, ffprobe, pdftoppm, latex, voices, ecnuKey] = await Promise.all([
        executable('ffmpeg', directories),
        executable('ffprobe', directories),
        executable('pdftoppm', directories),
        getLatexEnvironment().catch(() => ({ ready: false, message: 'LaTeX 环境检查失败。' })),
        systemVoices(shell),
        resolveEcnuKey().catch(() => ''),
    ]);
    // TeX 发行版常把自己的目录只写进 PATH 的尾部，这里补上 pdftoppm 所在目录再查一遍。
    const rasterizer = await findRasterizer(pdftoppm ? [...directories, dirname(pdftoppm)] : directories);
    const libass = await hasSubtitleFilter(ffmpeg);
    const chinese = voices.filter(voice => /^zh(-|_)?(CN|Hans)?/i.test(voice.culture) || /Huihui|Yaoyao|Kangkang|Xiaoxiao|Yunxi|Xiaoyi/i.test(voice.name));
    const voice = VOICE_PREFERENCE.find(name => chinese.some(item => item.name === name)) || chinese[0]?.name || '';

    // 配音有两条路：ChatECNU 在线合成（优先，音色自然）与本机系统语音（兜底）。
    // 挂了 key 但接口不可用时也能剪：渲染时会自动回退。
    const tts = ecnuKey ? 'ecnu' : voice ? 'system' : '';

    const missing = [];
    if (!ffmpeg) missing.push('ffmpeg（音画合成）');
    if (!rasterizer.command) missing.push('PDF 转帧程序（Ghostscript，或带 poppler-data 的 pdftoppm）');
    if (!latex.ready) missing.push('XeLaTeX 与中文字体（画面渲染）');
    if (!tts) missing.push('配音通道（配置 ChatECNU API key，或启用 Windows 中文语音）');

    return {
        ready: missing.length === 0,
        ffmpeg, ffprobe, pdftoppm, rasterizer, shell, voice, tts, libass,
        voices: ecnuKey ? TTS_VOICES : chinese.map(item => ({ id: item.name, label: item.name, note: '本机语音' })),
        defaultVoice: ecnuKey ? DEFAULT_TTS_VOICE : voice,
        engine: latex.engine || '',
        missing,
        message: missing.length
            ? `讲解视频需要处理：${missing.join('、')}。`
            : `已找到 ffmpeg、XeLaTeX 与 ${rasterizer.kind === 'ghostscript' ? 'Ghostscript' : 'pdftoppm'}；配音使用 ${ecnuKey ? 'ChatECNU ecnu-tts（音色自然）' : `本机语音 ${voice}`}。`,
    };
}

export async function getVideoEnvironment(refresh = false) {
    if (pending) return pending;
    if (!refresh && cached && Date.now() - checkedAt < 30000) return cached;
    pending = inspect();
    try { cached = await pending; checkedAt = Date.now(); return cached; }
    finally { pending = undefined; }
}
