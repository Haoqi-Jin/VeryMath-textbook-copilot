import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { buildIndex, searchIndex, defaultKey } from './textbook-rag.mjs';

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

  const readTextbookPages = defineTool({
    name: 'read_textbook_pages',
    label: '读取教材页面',
    description: '读取主教材 PDF 指定页码范围的正文、公式和图片。参数：start（起始页）、end（结束页）、images（图片模式：none/pages/all，默认 none）。',
    parameters: Type.Object({
      start: Type.Integer({ description: '起始 PDF 页码（从 1 开始）', minimum: 1 }),
      end: Type.Integer({ description: '结束 PDF 页码（包含）', minimum: 1 }),
      images: Type.Optional(Type.Union([
        Type.Literal('none'), Type.Literal('pages'), Type.Literal('all'),
      ], { description: 'none=纯文字, pages=原页校对, all=独立图片' })),
    }),
    execute: async (_toolCallId, params) => {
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
        return {
          content: [{ type: 'text', text: `已读取第 ${params.start}-${params.end} 页。内容保存在 ${outDir}。` }],
          details: { outputDir: outDir, stdout: result },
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
      + '返回页码与页内关键片段。回答教材概念、公式、运算方法、课后疑点时，'
      + '应先调用本工具定位页码，再用 read_textbook_pages 精读这些页，而不是凭空猜测页码或一次读很多页。'
      + '参数：query（用户疑问的关键句子）、top_k（最多返回页数，默认 6）、rebuild（可选，强制重建索引）。'
      + '首次使用会建全本索引（约 1–3 分钟，一次性成本），之后每次秒回。',
    parameters: Type.Object({
      query: Type.String({ description: '用户针对教材的疑问或概念，例如 "矩阵的乘法怎么运算"' }),
      top_k: Type.Optional(Type.Integer({ description: '返回页数，默认 6', minimum: 1, maximum: 20 })),
      rebuild: Type.Optional(Type.Boolean({ description: '若为 true 则重建索引（教材更新后使用）', default: false })),
    }),
    execute: async (_toolCallId, params) => {
      const ragDir = resolve(outputsDir, '.rag');
      const indexFile = resolve(ragDir, 'textbook-index.json');
      let apiKey;
      try { apiKey = await defaultKey(); } catch (error) { apiKey = null; }
      try {
        // 需要重建或索引缺失时懒构建
        if (params.rebuild || !await readableFile(indexFile)) {
          if (!apiKey) {
            return {
              content: [{ type: 'text', text: '无法建立语义索引：找不到 ChatECNU API key。请在 VeryMath 设置里配置 custom provider，或设置环境变量 CHATECNU_API_KEY。' }],
              details: { error: 'missing api key' }, isError: true,
            };
          }
          await buildIndex({
            pdfPath: textbookPath, outFile: indexFile, apiKey,
            onProgress: (message) => { console.error(`[rag] ${message}`); },
          });
        }
        const result = await searchIndex({ indexFile, query: params.query, apiKey, topK: params.top_k || 6 });
        if (!result.hits.length) {
          const hint = result.kind === 'vector'
            ? '向量检索没有命中该教材内容，请换一种问法，或用目录/页码定位。'
            : '教材中未找到包含该关键词的页面。';
          return { content: [{ type: 'text', text: `教材检索「${params.query}」无命中。${hint}` }], details: { kind: result.kind } };
        }
        const blocks = result.hits.map((hit, i) =>
          `[${i + 1}] 第 ${hit.page} 页${hit.label ? `（印刷页 ${hit.label}）` : ''}：${hit.text.replace(/\s+/g, ' ').slice(0, 220)}`);
        const text = `语义检索「${params.query}」命中 ${result.hits.length} 页，请用 read_textbook_pages 读取最相关的页码作答。\n\n${blocks.join('\n')}`;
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

  return [readTextbookPages, readFileTool, writeFileTool, listOutputsTool, searchTextbookTool];
}
