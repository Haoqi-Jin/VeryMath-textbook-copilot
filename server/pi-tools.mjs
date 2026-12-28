import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir, mkdir, stat, access } from 'node:fs/promises';
import { resolve, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { buildIndex, searchIndex, defaultKey, backfillIndexOcr, inspectTextbookIndex } from './textbook-rag.mjs';
import { looksGarbledPage } from '../shared/text-layer.mjs';
import { transcribePdfPage, visionApiKey } from './reference-text.mjs';
import { renderLectureVideo as renderVideo } from './video-render.mjs';
import { deleteArtifact, listArtifacts, renameArtifact } from './course-store.mjs';

const readPagesScript = fileURLToPath(new URL('../skills/textbook-parse/scripts/read-pages.mjs', import.meta.url));

const ARTIFACT_KIND_LABELS = {
  quiz: '练习卡片',
  markdown: '讲解笔记',
  mindmap: '思维导图',
  'knowledge-graph': '知识图谱',
  slides: '课件',
  video: '视频',
  file: '文件',
};

function artifactToolFacts(item) {
  const facts = [ARTIFACT_KIND_LABELS[item.kind] || item.kind];
  if (item.questionCount !== undefined) facts.push(`${item.questionCount} 道题`);
  if (item.nodeCount !== undefined) facts.push(`${item.nodeCount} 个节点、${item.edgeCount} 条连线`);
  if (item.slideCount) facts.push(`${item.slideCount} 页幻灯片`);
  if (item.chapterCount) facts.push(`${item.chapterCount} 个章节 PDF`);
  if (item.contentLength !== undefined) facts.push(`${item.contentLength} 字符`);
  if (item.filename) facts.push(item.filename);
  return facts.join(' · ');
}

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
  const { courseId, textbookPath, textbookDir, outputsDir, courseDir } = context;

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

  // 用户给出本机 PDF 路径时，不必先加入辅助资料：直接读指定页，并把原页图片交还给模型。
  // 图片会经 pi runtime 的 toolResult 多模态通道进入下一轮请求；文字层只作辅助，
  // 版式、选项和图表以原页为准，扫描页无需再让用户另发截图。
  const MAX_PDF_IMAGE_PAGES = 3;
  const MAX_PDF_TEXT_PAGES = 12;

  async function readCachedPdfSource(outDir, start, end, withImages) {
    try {
      const source = JSON.parse(await readFile(resolve(outDir, 'source.json'), 'utf8'));
      if (source?.start !== start || source?.end !== end || !Array.isArray(source.pages)
        || source.pages.length !== end - start + 1) return null;
      for (const page of source.pages) {
        await access(resolve(outDir, `page-${page.page}.txt`));
        if (withImages) {
          if (!page.preview) return null;
          await access(resolve(outDir, page.preview));
        }
      }
      return source;
    } catch {
      return null;
    }
  }

  const readPdfPagesTool = defineTool({
    name: 'read_pdf_pages',
    label: '读取 PDF 原页',
    description: '读取本机任意 PDF 文件的指定页，不需要先把 PDF 加入辅助资料。'
      + '返回文字层和原页图片；默认附上原页图片，图片会作为多模态输入交给支持视觉的模型。'
      + '参数：path（PDF 路径，绝对路径或相对课程目录）、start（起始页，默认 1）、end（结束页，默认与 start 相同）、'
      + 'images（pages=附原页图片（默认），none=只返回文字层）。'
      + `一次最多 ${MAX_PDF_IMAGE_PAGES} 页图片，纯文字最多 ${MAX_PDF_TEXT_PAGES} 页；超过请分段读取。`
      + '扫描页、文字层乱码或选项缺失时直接查看附上的原页图片，不要要求用户另发截图。',
    parameters: Type.Object({
      path: Type.String({ description: 'PDF 文件路径（绝对路径或相对于课程目录）' }),
      start: Type.Optional(Type.Integer({ description: '起始 PDF 页码（从 1 开始），默认 1', minimum: 1 })),
      end: Type.Optional(Type.Integer({ description: '结束 PDF 页码（包含），默认与 start 相同', minimum: 1 })),
      images: Type.Optional(Type.Union([
        Type.Literal('pages'), Type.Literal('none'),
      ], { description: 'pages=附上原页图片（默认）；none=只返回文字层' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const fail = (message, extra = {}) => ({
        content: [{ type: 'text', text: message }],
        details: { error: message, ...extra },
        isError: true,
      });
      const input = typeof params.path === 'string' ? params.path.trim() : '';
      if (!input) return fail('读取 PDF 失败：缺少 PDF 文件路径。');
      let pdfPath = input;
      try {
        if (/^file:\/\//i.test(pdfPath)) pdfPath = fileURLToPath(pdfPath);
        pdfPath = resolve(courseDir, pdfPath);
      } catch (error) {
        return fail(`读取 PDF 失败：无法解析路径 ${input}（${error.message}）。`);
      }
      if (extname(pdfPath).toLowerCase() !== '.pdf') {
        return fail(`读取 PDF 失败：只能读取 .pdf 文件，当前路径是 ${pdfPath}。`);
      }
      let info;
      try {
        info = await stat(pdfPath);
      } catch (error) {
        return fail(`读取 PDF 失败：找不到文件 ${pdfPath}。请确认路径完整、文件可访问；如果用户只给了文件名，请询问完整路径。`, { path: pdfPath });
      }
      if (!info.isFile()) return fail(`读取 PDF 失败：${pdfPath} 不是文件。`, { path: pdfPath });
      const start = params.start ?? 1;
      const end = params.end ?? start;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        return fail('读取 PDF 失败：页码必须是正整数，且 end 不得早于 start。');
      }
      const useImages = params.images !== 'none';
      const count = end - start + 1;
      const maxPages = useImages ? MAX_PDF_IMAGE_PAGES : MAX_PDF_TEXT_PAGES;
      if (count > maxPages) {
        const firstEnd = Math.min(end, start + maxPages - 1);
        return fail(`读取 PDF 失败：本次请求第 ${start}–${end} 页，共 ${count} 页，超过单次${useImages ? '图片' : '文字'}模式最多 ${maxPages} 页的上限。`
          + `请分次读取，例如先读第 ${start}–${firstEnd} 页${useImages ? '，或先用 images=none 只取文字层' : ''}。`, { path: pdfPath, start, end });
      }
      const fingerprint = createHash('sha1')
        .update(`${pdfPath}\0${info.size}\0${info.mtimeMs}`)
        .digest('hex')
        .slice(0, 12);
      const outDir = resolve(outputsDir, '.build', 'pdf-pages', `${fingerprint}-${start}-${end}`);
      let source = await readCachedPdfSource(outDir, start, end, useImages);
      if (!source) {
        try {
          await runScript([
            '--pdf', pdfPath,
            '--start', String(start),
            '--end', String(end),
            '--images', useImages ? 'pages' : 'none',
            '--out', outDir,
          ], { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE });
          source = JSON.parse(await readFile(resolve(outDir, 'source.json'), 'utf8'));
        } catch (error) {
          const message = String(error?.message || error || '未知错误')
            .replace(/^教材读取失败：/, '')
            .replaceAll('超过教材的', '超过 PDF 的');
          const total = /超过\s*(?:教材|PDF)\s*的\s*(\d+)\s*页/.exec(message)?.[1];
          return fail(`读取 PDF 失败：${message}${total ? ` 这份 PDF 共 ${total} 页。` : ''}`, { path: pdfPath, start, end });
        }
      }
      const totalPages = Number(source.totalPages) || '未知';
      const pageParts = [];
      const attached = [];
      const imageFailures = [];
      for (const page of source.pages) {
        const rawText = typeof page.text === 'string' ? page.text.trim() : '';
        const label = page.label && String(page.label) !== String(page.page)
          ? `（PDF 页标签：${page.label}）` : '';
        let body;
        if (!rawText) body = '（这一页没有可提取的文字层；请查看原页图片。）';
        else if (looksGarbledPage(rawText)) body = '（这一页的文字层疑似乱码，已省略；请以原页图片为准。）';
        else body = rawText;
        pageParts.push(`--- 第 ${page.page} 页${label} ---\n${body}`);
        if (!useImages) continue;
        if (!page.preview) {
          imageFailures.push(`第 ${page.page} 页没有生成原页预览。`);
          continue;
        }
        try {
          const data = (await readFile(resolve(outDir, page.preview))).toString('base64');
          attached.push({ page: page.page, data });
        } catch (error) {
          imageFailures.push(`第 ${page.page} 页原页图片读取失败：${error.message}`);
        }
      }
      let head = `直接读取 PDF：${pdfPath}\n共 ${totalPages} 页，本次读取第 ${start}–${end} 页。`;
      head += useImages
        ? `\n随本结果附上${attached.length ? `第 ${attached.map(item => item.page).join('、')} 页的` : ''}原页图片`
          + '（按页码顺序）。请直接依据原页图片核对题干、选项、公式、图表和版式；文字层只作辅助，'
          + '文字层缺失、乱码或与图片不一致时以原页图片为准。'
        : '\n本次只返回文字层，没有附原页图片；需要看原页时请用 images=pages 重试。';
      if (imageFailures.length) head += `\n${imageFailures.join('\n')}`;
      const content = [{ type: 'text', text: `${head}\n\n${pageParts.join('\n\n')}` }];
      for (const item of attached) {
        content.push({ type: 'text', text: `第 ${item.page} 页原页图片：` });
        content.push({ type: 'image', data: item.data, mimeType: 'image/png' });
      }
      return {
        content,
        details: {
          path: pdfPath,
          start,
          end,
          totalPages: source.totalPages,
          outputDir: outDir,
          imagePages: attached.map(item => item.page),
        },
      };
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

  const listArtifactsTool = defineTool({
    name: 'list_artifacts',
    label: '列出学习资料',
    description: '列出当前课程“学习资料”里保存的生成资料（练习卡片、讲解笔记、思维导图、知识图谱、课件、视频、文件），'
      + '返回 id、类型、标题、题量等摘要和记录文件路径。用于查重、确认要改名或删除的资料。'
      + '注意：这是资料库记录，不是 list_outputs 返回的 outputs 文件；需要看完整内容时，可读取返回的 file 路径。'
      + '练习卡片显示的是这些结果记录，只改 outputs/quizzes 下的题文件不会改变卡片。',
    parameters: Type.Object({
      kind: Type.Optional(Type.Union([
        Type.Literal('quiz'), Type.Literal('markdown'), Type.Literal('mindmap'), Type.Literal('knowledge-graph'),
        Type.Literal('slides'), Type.Literal('video'), Type.Literal('file'),
      ], { description: '只列出某一类资料。' })),
      query: Type.Optional(Type.String({ description: '按资料标题或 id 中的文字筛选。' })),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const all = await listArtifacts(courseId);
        const query = params.query?.trim().toLowerCase();
        const items = all.filter(item => (!params.kind || item.kind === params.kind)
          && (!query || item.title.toLowerCase().includes(query) || item.id.toLowerCase().includes(query)));
        if (!items.length) {
          const text = all.length
            ? `没有符合筛选条件的学习资料；资料库共有 ${all.length} 份，可去掉 kind/query 再列一次。`
            : '学习资料库里还没有生成资料。';
          return { content: [{ type: 'text', text }], details: { total: all.length, items: [] } };
        }
        const lines = items.map((item, index) => {
          const name = `《${item.title}》`;
          const id = item.id;
          const file = item.path;
          const updated = item.savedAt ? `，文件更新时间 ${item.savedAt}` : '';
          return `${index + 1}. ${name}（${artifactToolFacts(item)}）\n   id: ${id}\n   file: ${file}${updated}`;
        });
        const text = `学习资料库中有 ${all.length} 份生成资料${items.length === all.length ? '' : `，符合条件的有 ${items.length} 份`}：\n`
          + `${lines.join('\n')}\n\n`
          + '要改标题用 rename_artifact，要从资料库删除用 delete_artifact；删除只移走资料库记录，不删除 outputs 中的成品文件。';
        return { content: [{ type: 'text', text }], details: { total: all.length, items } };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `列出学习资料失败：${error.message}` }],
          details: { error: error.message },
          isError: true,
        };
      }
    },
  });

  const renameArtifactTool = defineTool({
    name: 'rename_artifact',
    label: '重命名学习资料',
    description: '修改一份生成资料在“学习资料”里的标题。只改资料库里的标题，不改题目或正文，'
      + '也不重命名 outputs 下的成品文件。先用 list_artifacts 找到资料 id；新标题最多 200 个字符。',
    parameters: Type.Object({
      id: Type.String({ description: '要改名的生成资料 id（由 list_artifacts 返回）' }),
      title: Type.String({ description: '新的资料标题' }),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const updated = await renameArtifact(courseId, params.id, params.title);
        return {
          content: [{ type: 'text', text: `已把资料 ${updated.id} 的标题改为“${updated.title}”。` }],
          details: updated,
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `重命名学习资料失败：${error.message}` }],
          details: { error: error.message },
          isError: true,
        };
      }
    },
  });

  const deleteArtifactTool = defineTool({
    name: 'delete_artifact',
    label: '删除学习资料记录',
    description: '把一份生成资料从“学习资料”资料库中移除：只移走资料库记录，不删除 outputs 下的成品、图片或源文件。'
      + '记录会移到 outputs/.build/artifact-trash 以便人工恢复；旧对话里已显示的卡片不会因此被改写。'
      + '只在用户明确要求删除这份资料时调用；先用 list_artifacts 核对 id，不确定删哪一份时先向用户确认。',
    parameters: Type.Object({
      id: Type.String({ description: '要删除的生成资料 id（由 list_artifacts 返回）' }),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const removed = await deleteArtifact(courseId, params.id);
        return {
          content: [{
            type: 'text',
            text: `已从学习资料库移除《${removed.title}》（id ${removed.id}）。记录已移到 ${removed.trashPath}；`
              + 'outputs 中的成品文件没有删除，旧对话里已经显示的卡片文字也不会被改写。',
          }],
          details: removed,
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `删除学习资料失败：${error.message}` }],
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

  return [readTextbookPages, readPdfPagesTool, readFileTool, writeFileTool, listOutputsTool, listArtifactsTool, renameArtifactTool, deleteArtifactTool, searchTextbookTool, renderLectureVideoTool];
}
