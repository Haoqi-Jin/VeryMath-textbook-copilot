import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { buildIndex, searchIndex, defaultKey, backfillIndexOcr, inspectTextbookIndex } from './textbook-rag.mjs';
import { looksGarbledPage } from '../shared/text-layer.mjs';
import { transcribePdfPage, visionApiKey } from './reference-text.mjs';
import { renderLectureVideo as renderVideo } from './video-render.mjs';

const readPagesScript = fileURLToPath(new URL('../skills/textbook-parse/scripts/read-pages.mjs', import.meta.url));

async function readableFile(path) {
  try { await readFile(path); return true; }
  catch { return false; }
}

function runScript(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [readPagesScript, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('exit', code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `脚本退出代码 ${code}`));
    });
    child.on('error', reject);
  });
}

export function createPiTools(context) {
  const { textbookPath, textbookDir, outputsDir, courseDir } = context;

  // 教材读取脚本只抽 PDF 文字层；扫描页（无文字层）和文字层乱码的页这里用视觉模型补做转写
  // （失败回落本地 OCR），并把结果写回 source.json 与 page-N.txt，和辅助资料的提取一致。
  async function transcribeScannedPages(outDir, signal) {
    const sourceFile = resolve(outDir, 'source.json');
    let source;
    try { source = JSON.parse(await readFile(sourceFile, 'utf8')); }
    catch { return { transcribed: 0, message: '' }; }
    const pending = (source.pages || []).filter(page => !page.transcriptionTried
      && (page.needsVisualReading || looksGarbledPage(page.text)));
    if (!pending.length) return { transcribed: 0, message: '' };
    const cacheDir = resolve(outputsDir, '.rag', 'ocr-cache');
    let apiKey;
    let transcribed = 0;
    const notes = [];
    for (const page of pending) {
      if (signal?.aborted) throw signal.reason;
      // 建索引时已经转写过的页直接复用缓存，避免每读一次教材又计一次视觉模型费用。
      let result;
      try {
        const cached = JSON.parse(await readFile(resolve(cacheDir, `${page.page}.json`), 'utf8'));
        if (cached?.text) result = { text: cached.text, source: cached.source || 'ocr', notes: cached.notes || [] };
      } catch { /* 没有缓存就现转写 */ }
      if (!result) {
        apiKey ||= await visionApiKey();
        result = await transcribePdfPage({ pdfPath: textbookPath, page: page.page, apiKey, signal });
      }
      page.transcriptionTried = true;
      if (result.text) {
        page.text = result.text;
        page.needsVisualReading = false;
        page.recognized = result.source || 'ocr';
        await writeFile(resolve(outDir, `page-${page.page}.txt`), result.text, 'utf8');
        transcribed += 1;
      } else if (result.notes?.length) notes.push(result.notes.join('；'));
    }
    await writeFile(sourceFile, JSON.stringify(source, null, 2), 'utf8');
    const message = transcribed
      ? `其中 ${transcribed} 页扫描页/乱码页已转写为文字（视觉模型优先，失败回落本地 OCR）。`
      : `其中有 ${pending.length} 页扫描页/乱码页未能转写：${notes[0] || '缺少可用的识别工具'}。`;
    return { transcribed, message };
  }

  const readTextbookPages = defineTool({
    name: 'read_textbook_pages',
    label: '读取教材页面',
    description: '读取主教材 PDF 指定页码范围的正文、公式和图片。扫描页（无文字层）和文字层乱码（字体缺少映射）的页会自动用视觉模型转写为文字并写回 page-N.txt。参数：start（起始页）、end（结束页）、images（图片模式：none/pages/all，默认 none）。',
    parameters: Type.Object({
      start: Type.Integer({ description: '起始 PDF 页码（从 1 开始）', minimum: 1 }),
      end: Type.Integer({ description: '结束 PDF 页码（包含）', minimum: 1 }),
      images: Type.Optional(Type.Union([
        Type.Literal('none'), Type.Literal('pages'), Type.Literal('all'),
      ], { description: 'none=纯文字, pages=原页校对, all=独立图片' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const imageMode = params.images || 'none';
      const outDir = resolve(outputsDir, '.build', 'textbook-content');
      await mkdir(outDir, { recursive: true });
      try {
        const result = await runScript([
          '--pdf', textbookPath,
          '--start', String(params.start),
          '--end', String(params.end),
          '--images', imageMode,
          '--out', outDir,
        ], { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE });
        const scanned = await transcribeScannedPages(outDir, signal);
        return {
          content: [{ type: 'text', text: `已读取第 ${params.start}-${params.end} 页。内容保存在 ${outDir}。${scanned.message ? ` ${scanned.message}` : ''}` }],
          details: { outputDir: outDir, stdout: result, transcribed: scanned.transcribed },
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `读取教材页面失败：${error.message}` }],
          details: { error: error.message },
          isError: true,
        };
      }
    },
  });

  const readFileTool = defineTool({
    name: 'read_file',
    label: '读取文件',
    description: '读取指定路径的文件内容。路径可以是绝对路径或相对于课程目录的路径。',
    parameters: Type.Object({
      path: Type.String({ description: '文件路径（绝对路径或相对于课程目录）' }),
    }),
    execute: async (_toolCallId, params) => {
      const filePath = resolve(params.path);
      try {
        const content = await readFile(filePath, 'utf8');
        return { content: [{ type: 'text', text: content }], details: { path: filePath } };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `读取文件失败：${error.message}` }],
          details: { error: error.message },
          isError: true,
        };
      }
    },
  });

  const writeFileTool = defineTool({
    name: 'write_file',
    label: '写入文件',
    description: '将内容写入指定路径的文件。路径应相对于 outputs 目录。',
    parameters: Type.Object({
      path: Type.String({ description: '相对于 outputs 目录的文件路径' }),
      content: Type.String({ description: '文件内容' }),
    }),
    execute: async (_toolCallId, params) => {
      const filePath = resolve(outputsDir, params.path);
      await mkdir(resolve(filePath, '..'), { recursive: true });
      await writeFile(filePath, params.content, 'utf8');
      return {
        content: [{ type: 'text', text: `已写入 ${relative(outputsDir, filePath)}` }],
        details: { path: filePath, relativePath: relative(outputsDir, filePath) },
      };
    },
  });

  const listOutputsTool = defineTool({
    name: 'list_outputs',
    label: '列出输出文件',
    description: '列出 outputs 目录下的文件和子目录。',
    parameters: Type.Object({
      subdir: Type.Optional(Type.String({ description: '子目录（如 notes/, slides/, mindmaps/）' })),
    }),
    execute: async (_toolCallId, params) => {
      const dir = params.subdir ? resolve(outputsDir, params.subdir) : outputsDir;
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        const listing = entries.map(e => `${e.isDirectory() ? '📁' : '📄'} ${e.name}`).join('\n');
        return { content: [{ type: 'text', text: listing || '目录为空' }], details: { dir } };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `列出文件失败：${error.message}` }],
          details: { error: error.message },
          isError: true,
        };
      }
    },
  });

  const searchTextbookTool = defineTool({
    name: 'search_textbook_pages',
    label: '语义检索教材页',
    description: '对主教材做语义检索（ChatECNU 向量，计 credits）：用问题命中最相关的 top-K 个 PDF 页码，'
      + '并直接返回这些页的中段正文片段。回答教材概念、公式、运算方法、课后疑点时应先调用本工具。'
      + '返回的片段已包含正文，通常足以直接作答，不要为了同一句话反复调用 read_textbook_pages；'
      + '仅当需要精确的公式排版、图片或确认为碎片文本需要核对原页时才读页，且一次最多读 1–2 页、用 images=none。'
      + '参数：query（用户疑问的关键句子）、top_k（最多返回页数，默认 4）。'
      + '首次使用会建全本索引（约 1–3 分钟，一次性成本），之后每次秒回；'
      + '教材里的扫描页/文字层乱码的页会用视觉模型转写为文字后参与检索（首次可能多花几十秒）；'
      + '如果整本文字层都是乱码，本工具会说明索引不可靠，此时请改用 read_textbook_pages 按页读取。',
    parameters: Type.Object({
      query: Type.String({ description: '用户针对教材的疑问或概念，例如 "矩阵的乘法怎么运算"' }),
      top_k: Type.Optional(Type.Integer({ description: '返回页数，默认 4', minimum: 1, maximum: 10 })),
      rebuild: Type.Optional(Type.Boolean({ description: '若为 true 则重建索引（教材更新后使用）', default: false })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const ragDir = resolve(outputsDir, '.rag');
      const indexFile = resolve(ragDir, 'textbook-index.json');
      let apiKey;
      try { apiKey = await defaultKey(); } catch (error) { apiKey = null; }
      try {
        // 需要重建或索引缺失时懒构建。没有 ChatECNU key 也能建关键词索引，
        // 否则用 OpenAI 等服务商的用户每次检索都会撞上错误提示。
        if (params.rebuild || !await readableFile(indexFile)) {
          await buildIndex({
            pdfPath: textbookPath, outFile: indexFile, apiKey, signal,
            onProgress: (message) => { console.error(`[rag] ${message}`); },
          });
        }
        // 整本文字层乱码（字体缺少映射）时旧索引不可用：不让模型拿乱码片段作答，
        // 也不在每次检索时花大量时间逐页补转写——改由 read_textbook_pages 按需转写。
        const quality = await inspectTextbookIndex(indexFile);
        if (quality.garbledRatio > 0.25) {
          return {
            content: [{
              type: 'text',
              text: `这本教材的文字层大面积是乱码（字体缺少字符映射，约 ${quality.garbled}/${quality.pages} 页），现有语义索引不可靠，这次没有返回片段。请改用 read_textbook_pages 读取目录或页码对应的页——工具会把乱码页自动转写为文字；不要依据旧索引片段作答。`,
            }],
            details: { garbled: quality.garbled, pages: quality.pages },
          };
        }
        // 老索引里没转写的扫描页：检索前补做转写（每次最多 16 页，剩下的下次继续）。
        let ocrNote = '';
        try {
          const { scanned, remaining } = await backfillIndexOcr({
            pdfPath: textbookPath, indexFile, apiKey, limit: 16, signal,
            onProgress: (message) => { console.error(`[rag] ${message}`); },
          });
          if (scanned) ocrNote = `\n\n（本次把 ${scanned} 页扫描页转写为文字并加入检索${remaining ? `，还有 ${remaining} 页待下次继续` : ''}。）`;
        } catch (error) {
          console.error(`[rag] 扫描页转写失败：${error.message}`);
        }
        const result = await searchIndex({ indexFile, query: params.query, apiKey, topK: params.top_k || 4 });
        if (!result.hits.length) {
          return {
            content: [{ type: 'text', text: `教材检索「${params.query}」无命中。请换一种问法，或改用目录/页码定位相关章节。` }],
            details: { kind: result.kind },
          };
        }
        const blocks = result.hits.map((hit, i) =>
          `——位于第 ${hit.page} 页${hit.label ? `（印刷页 ${hit.label}）` : ''}——\n${hit.text.replace(/\s+/g, ' ').trim().slice(0, 900)}`);
        // 关键词模式要说明，否则模型会以为命中的就是"语义最相关"的页。
        const modeNote = result.kind === 'keyword'
          ? '\n\n（当前为关键词匹配模式：未配置 ChatECNU 向量服务，按文字包含度排序；命中不准时改用目录定位页码。）'
          : '';
        const text = `按「${params.query}」在本教材中检索到以下相关页面正文（可直接据此作答，不必再读页）：\n\n${blocks.join('\n\n')}${modeNote}${ocrNote}`;
        return {
          content: [{ type: 'text', text }],
          details: { kind: result.kind, pages: result.hits.map(h => h.page) },
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `教材语义检索失败：${error.message}` }],
          details: { error: error.message }, isError: true,
        };
      }
    },
  });

  const renderLectureVideoTool = defineTool({
    name: 'render_lecture_video',
    label: '渲染讲解视频',
    description: '把分镜渲染成带配音和字幕的 mp4 讲解视频，自动排版画面、合成音轨并写入 outputs/videos/。'
      + '参数：title（视频标题）、segments（分镜数组，每段含 title 页面标题、bullets 页面要点、narration 口播旁白）、'
      + 'theme（可选，navy/ivory/banner）、voice（可选音色）、speed（可选语速 0.7–1.3）、subtitles（可选，默认 burn）。'
      + '旁白用口语中文，不要写 LaTeX 公式；字幕由旁白自动断句生成。返回视频相对路径、时长与字幕文件。',
    parameters: Type.Object({
      title: Type.String({ description: '视频标题，同时作为文件名' }),
      segments: Type.Array(Type.Object({
        title: Type.String({ description: '本段页面标题' }),
        bullets: Type.Optional(Type.Array(Type.String(), { description: '本段页面要点，可含 $...$ 公式' })),
        narration: Type.String({ description: '本段口播旁白，口语中文，60–150 字，不要写公式或 LaTeX 命令' }),
      }), { minItems: 1, maxItems: 12, description: '分镜，按讲解顺序排列' }),
      theme: Type.Optional(Type.Union([Type.Literal('navy'), Type.Literal('ivory'), Type.Literal('banner')],
        { description: '画面模板，默认 navy' })),
      voice: Type.Optional(Type.String({
        description: '配音音色：male_steady（默认，稳重学长）、liwa（女声）、xiayu、male_warm、'
          + 'male_philosophy、male_news、yunze、female_sweet、female_literary、female_news',
      })),
      speed: Type.Optional(Type.Number({ description: '语速倍数，0.7–1.3，默认 1。讲解偏慢可用 0.95', minimum: 0.7, maximum: 1.3 })),
      subtitles: Type.Optional(Type.Union([Type.Literal('burn'), Type.Literal('file'), Type.Literal('none')],
        { description: 'burn（默认，字幕烧进画面）| file（只输出 SRT 文件）| none（不加字幕）' })),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params, signal, onUpdate) => {
      try {
        const result = await renderVideo({
          title: params.title,
          segments: params.segments,
          themeId: params.theme || 'navy',
          voice: params.voice,
          speed: params.speed,
          subtitles: params.subtitles,
          outputsDir,
          signal,
          onProgress: (message) => onUpdate?.({
            content: [{ type: 'text', text: message }],
            details: { progress: message },
          }),
        });
        return {
          content: [{
            type: 'text', text: `讲解视频已生成：${result.relativePath}（${result.segments} 段，约 ${result.seconds} 秒，配音 ${result.voice}`
              + `${result.subtitlePath ? `，字幕 ${result.subtitlePath}` : '，无字幕'}）。`
              + `在结果 JSON 中写 kind 为 video，url 用 "${result.relativePath}"，title 使用视频标题。`
          }],
          details: result,
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `讲解视频生成失败：${error.message}` }],
          details: { error: error.message },
          isError: true,
        };
      }
    },
  });

  return [readTextbookPages, readFileTool, writeFileTool, listOutputsTool, searchTextbookTool, renderLectureVideoTool];
}
