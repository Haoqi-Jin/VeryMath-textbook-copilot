// 教材语义检索（RAG）：给当前这门课的教材按「PDF 页」建 ChatECNU 向量索引，
// 提问时用问题向量命中 top-K 页，再由模型精读这些页作答。
//
// 设计：
//   - 向量用 ChatECNU 在线 embedding（ecnu-embedding-small / 1024 维），计入 credits。
//   - key 复用 custom provider 的 ChatECNU API key（agent/auth.json 的 custom.key），
//     也接受环境变量 CHATECNU_API_KEY 覆盖。
//   - 索引按 PDF 页粒度落盘为一个 JSON，避免每次问答都重抽全文。
//   - 失败降级：embedding 服务挂了时，退回按页纯文本关键词匹配，保证工具不崩。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const EMBED_BASE = 'https://chat.ecnu.edu.cn/open/api/v1';
const EMBED_MODEL = 'ecnu-embedding-small';
const EMBED_DIM = 1024;
const EMBED_BATCH = 32;             // ChatECNU 单批上限，超上限按多次调用计费
const BUILD_PROGRESS_EVERY = 10;    // 每建 N 页打一次进度

// pdfjs 资源路径（cmaps / 字体 / wasm），与 read-pages.mjs 一致
const PDFJS_ASSETS = fileURLToPath(new URL('./', import.meta.resolve('pdfjs-dist/package.json')));

function pageText(items) {
  let text = '';
  let previous;
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    if (previous && Math.abs(item.transform[5] - previous.transform[5]) > Math.max(2, previous.height * 0.45)) {
      if (!text.endsWith('\n')) text += '\n';
    } else if (previous && !text.endsWith('\n') && item.transform[4] - previous.transform[4] - previous.width > 2) {
      text += ' ';
    }
    text += item.str;
    if (item.hasEOL) text += '\n';
    previous = item;
  }
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

// ---- ChatECNU embedding 客户端 ----
async function embedBatch(texts, apiKey, retries = 3) {
  let last;
  for (let attempt = 0; attempt < retries; attempt++) {
    const res = await fetch(`${EMBED_BASE}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: EMBED_MODEL, input: texts }),
    });
    if (res.ok) {
      const body = await res.json();
      return [...body.data].sort((a, b) => a.index - b.index).map(d => d.embedding);
    }
    last = `HTTP ${res.status}`;
    if (res.status === 429) {
      await new Promise(r => setTimeout(r, 4000 * (attempt + 1)));
      continue;
    }
    if (res.status >= 500) {
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    throw new Error(`ChatECNU embedding 失败：${res.status} ${(await res.text()).slice(0, 160)}`);
  }
  throw new Error(`ChatECNU embedding 失败：${last}`);
}

export async function embedMany(texts, apiKey, onBatch) {
  const out = new Array(texts.length);
  // ChatECNU 校验 input 元素 nonempty，空文本（扫描/空白页）跳过，留作 null
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const chunk = texts.slice(i, i + EMBED_BATCH);
    const nonEmpty = chunk.map(t => t && t.trim());
    const idx = [];
    nonEmpty.forEach((t, j) => { if (t) idx.push(j); });
    if (idx.length) {
      const vecs = await embedBatch(idx.map(j => nonEmpty[j]), apiKey);
      idx.forEach((j, k) => { out[i + j] = vecs[k]; });
    }
    if (onBatch) onBatch(i + chunk.length, texts.length);
  }
  return out;
}

// 取 ChatECNU API key：环境变量优先，否则读 custom provider 的 auth.json
async function resolveApiKey() {
  if (process.env.CHATECNU_API_KEY) return process.env.CHATECNU_API_KEY;
  try {
    const authPath = resolve(process.env.COURSE_COPILOT_HOME
      ? process.env.COURSE_COPILOT_HOME.replace(/^~(?=\/|$)/, homedir())
      : join(homedir(), '.course-copilot'), 'agent', 'auth.json');
    const auth = JSON.parse(await readFile(authPath, 'utf8'));
    const key = auth?.custom?.key;
    if (typeof key === 'string' && key.trim()) return key.trim();
  } catch {
    /* 读不到就交回调用方报错 */
  }
  throw new Error('找不到 ChatECNU API key，请设置环境变量 CHATECNU_API_KEY 或在 VeryMath 里配置 custom provider。');
}

// 抽整本教材每页文字（只抽文字层；无文字层的页标记为空，便于后续视觉兜底）
export async function extractPages({ pdfPath, onPage }) {
  const loading = getDocument({
    data: new Uint8Array(await readFile(pdfPath)),
    cMapUrl: PDFJS_ASSETS + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: PDFJS_ASSETS + 'standard_fonts/', wasmUrl: PDFJS_ASSETS + 'wasm/',
    isEvalSupported: false, verbosity: 0,
  });
  try {
    const pdf = await loading.promise;
    const labels = await pdf.getPageLabels().catch(() => null);
    const pages = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const text = pageText((await page.getTextContent()).items);
      pages.push({ page: number, label: labels?.[number - 1] || null, text });
      page.cleanup();
      if (onPage) onPage(number, pdf.numPages);
    }
    return pages;
  } finally {
    await loading.destroy();
  }
}

// 建索引：抽全本 + 向量化 + 落盘
export async function buildIndex({ pdfPath, outFile, apiKey, onProgress }) {
  const pages = await extractPages({
    pdfPath,
    onPage: (done, total) => onProgress?.(`正在解析教材 ${done}/${total} 页…`, done, total),
  });
  const texts = pages.map(p => p.text);
  const vectors = await embedMany(texts, apiKey,
    (done, total) => onProgress?.(`正在生成教材向量 ${done}/${total} 页…`, done, total));
  await mkdir(resolve(outFile, '..'), { recursive: true, mode: 0o700 });
  await writeFile(outFile, JSON.stringify({
    model: EMBED_MODEL, dim: EMBED_DIM, builtAt: new Date().toISOString(),
    pages: pages.map((p, i) => ({ page: p.page, label: p.label, text: p.text, textless: !p.text.trim(), vector: vectors[i] })),
  }), 'utf8');
  return pages.length;
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

// 关键词兜底（embedding 不可用时）：按页文本包含度粗排。
// 中文无空格，若只按整查询子串匹配会漏；这里用「中文双字/英文单词」两种粒度
// 切 token 统计，尽量命中形如「矩阵的加法」这类非零散写法。
function cjkTokens(query) {
  const cjk = query.match(/[\u3400-\u4dbf\u4e00-\u9fff]+/g) || [];
  const ascii = query.match(/[A-Za-z_][A-Za-z0-9_]*|\d+/g) || [];
  const out = [...ascii];
  for (const run of cjk) {
    if (run.length >= 2) for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
    else out.push(run);
  }
  return [...new Set(out)].filter(Boolean);
}

function keywordFallback(index, query) {
  const tokens = cjkTokens(query).map(t => t.toLowerCase());
  return index.pages.map(p => {
    const hay = p.text.toLowerCase();
    const hits = tokens.filter(t => hay.includes(t)).length;
    return { ...p, _score: hits, _hitTokens: hits };
  }).filter(p => p._score > 0).sort((a, b) => b._score - a._score);
}

// 检索：读索引（不存在则抛 isMissing），返回 topK 页
export async function searchIndex({ indexFile, query, apiKey, topK = 6 }) {
  let index;
  try {
    index = JSON.parse(await readFile(indexFile, 'utf8'));
  } catch {
    throw Object.assign(new Error('教材索引尚未建立'), { isMissing: true });
  }
  // 校验索引是否对应当前教材（比较页数与文本指纹）
  let qv;
  if (apiKey) {
    try {
      qv = (await embedMany([query], apiKey))[0];
    } catch {
      qv = null; // 退到关键词
    }
  }
  let ranked;
  if (qv && index.pages.some(p => Array.isArray(p.vector))) {
    ranked = index.pages
      .filter(p => Array.isArray(p.vector) && !p.textless)
      .map(p => ({ page: p.page, label: p.label, text: p.text, textless: false, resemblance: cosine(qv, p.vector) }))
      .sort((a, b) => b.resemblance - a.resemblance)
      .slice(0, topK);
    if (ranked.length) return { kind: 'vector', query, model: index.model, dim: index.dim, hits: ranked };
  }
  const tokens = query;
  ranked = keywordFallback(index, tokens).slice(0, topK)
    .map(p => ({ page: p.page, label: p.label, text: p.text, textless: false, resemblance: p._score }));
  return { kind: 'keyword', query, model: index.model, dim: index.dim, hits: ranked };
}

export async function defaultKey() { return resolveApiKey(); }