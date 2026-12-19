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
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { ECNU_BASE as EMBED_BASE, resolveEcnuKey } from './ecnu-key.mjs';
import { transcribePdfPage } from './reference-text.mjs';
import { looksGarbledPage } from '../shared/text-layer.mjs';

// 教材这一页要不要转写：文字层几乎为空（扫描页 / 纯图片页），或整页是字体缺映射造成的乱码。
// 不能照搬辅助资料里「中文占比过低」那条规则——数学教材的公式页、英文教材的整本书
// 中文占比都低，却都有完好的文字层，照搬会把整本书送去 OCR、白花时间和 credits。
function needsPageTranscription(text) {
  return String(text || '').replace(/\s/g, '').length < 30 || looksGarbledPage(text);
}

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

// 取 ChatECNU API key：环境变量优先，否则读 custom provider 的 auth.json。
// 实现集中在 ecnu-key.mjs，语音与重排序模块共用同一套逻辑。
async function resolveApiKey() { return resolveEcnuKey(); }

// 抽整本教材每页文字。文字层为空或整页乱码的页本身没有可用文字，
// 打开 ocr 后交给视觉模型转写（失败回退本地 Tesseract），结果按页缓存在 ocrCacheDir，
// 这样重建索引不会重复计费；引用语义与「辅助资料」的提取完全一致。
export async function extractPages({ pdfPath, onPage, ocr = false, apiKey = null, ocrCacheDir = '', signal }) {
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
      signal?.throwIfAborted();
      const page = await pdf.getPage(number);
      let text = pageText((await page.getTextContent()).items);
      let source = 'text';
      let ocrTried = false;
      if (needsPageTranscription(text)) {
        if (ocr) {
          const cacheFile = ocrCacheDir ? join(ocrCacheDir, `${number}.json`) : '';
          let cached = null;
          if (cacheFile) {
            try { cached = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { /* 没缓存就现转 */ }
          }
          if (cached?.text) {
            text = cached.text;
            source = cached.source || 'ocr';
            ocrTried = true;
          } else {
            const result = await transcribePdfPage({ pdfPath, page: number, apiKey, signal });
            ocrTried = true;
            if (result.text) { text = result.text; source = result.source || 'ocr'; }
            if (cacheFile && result.text) {
              await mkdir(ocrCacheDir, { recursive: true, mode: 0o700 });
              await writeFile(cacheFile, JSON.stringify({ text: result.text, source: result.source, notes: result.notes }), 'utf8');
            }
            if (result.notes?.length) console.error(`[rag] 第 ${number} 页转写提示：${result.notes.join('；')}`);
          }
        }
      }
      pages.push({ page: number, label: labels?.[number - 1] || null, text, source, ocrTried });
      page.cleanup();
      if (onPage) onPage(number, pdf.numPages);
    }
    return pages;
  } finally {
    await loading.destroy();
  }
}

// 建索引：抽全本 + 向量化 + 落盘。
// 没配 ChatECNU key（用 OpenAI/Anthropic 等别的服务商的人）时，只落纯文本页，
// 检索自动走关键词匹配——功能降级但不断掉，仍能按页定位内容。
export async function buildIndex({ pdfPath, outFile, apiKey, onProgress, ocr = true, ocrCacheDir, signal }) {
  const cacheDir = ocrCacheDir || resolve(outFile, '..', 'ocr-cache');
  const pages = await extractPages({
    pdfPath, ocr, apiKey, ocrCacheDir: cacheDir, signal,
    onPage: (done, total) => onProgress?.(`正在解析教材 ${done}/${total} 页…`, done, total),
  });
  const transcribed = pages.filter(page => page.source !== 'text').length;
  if (transcribed) onProgress?.(`已转写 ${transcribed} 页扫描页（视觉模型 / 本地 OCR）。`, pages.length, pages.length);
  const texts = pages.map(p => p.text);
  let vectors = [];
  if (apiKey) {
    vectors = await embedMany(texts, apiKey,
      (done, total) => onProgress?.(`正在生成教材向量 ${done}/${total} 页…`, done, total));
  } else {
    onProgress?.('未配置 ChatECNU，索引使用关键词匹配（不影响定位页码）。', pages.length, pages.length);
  }
  await mkdir(resolve(outFile, '..'), { recursive: true, mode: 0o700 });
  await writeFile(outFile, JSON.stringify({
    model: apiKey ? EMBED_MODEL : 'keyword', dim: apiKey ? EMBED_DIM : 0, builtAt: new Date().toISOString(),
    pages: pages.map((p, i) => ({
      page: p.page, label: p.label, text: p.text,
      // 转写失败后仍是空的或乱码的页：没有可用文字，检索时排除。
      textless: !p.text.trim() || needsPageTranscription(p.text),
      source: p.source, ...(p.ocrTried ? { ocrTried: true } : {}), vector: vectors[i] ?? null,
    })),
  }), 'utf8');
  return pages.length;
}

// 给已有索引补做扫描页转写：老索引里 textless 的页（以及中文占比过低的页）按页转写，
// 文本写回索引并（有向量时）补上向量；已尝试过的页标记 ocrTried，避免每次查询都重新试。
// 每次最多处理 limit 页，剩下的留给下一次检索继续。
export async function backfillIndexOcr({ pdfPath, indexFile, apiKey, limit = 16, onProgress, signal }) {
  let index;
  try { index = JSON.parse(await readFile(indexFile, 'utf8')); } catch { return { scanned: 0, remaining: 0 }; }
  const targets = index.pages.filter(page => !page.ocrTried && (page.textless || needsPageTranscription(page.text)));
  if (!targets.length) return { scanned: 0, remaining: 0 };
  const batch = targets.slice(0, limit);
  const changed = [];
  let done = 0;
  for (const page of batch) {
    signal?.throwIfAborted();
    onProgress?.(`正在转写教材扫描页 第 ${page.page} 页…`);
    try {
      const result = await transcribePdfPage({ pdfPath, page: page.page, apiKey, signal });
      page.ocrTried = true;
      if (result.text) {
        page.text = result.text;
        page.textless = false;
        page.source = result.source || 'ocr';
        page.vector = null;
        changed.push(page);
        done += 1;
      }
      if (result.notes?.length) console.error(`[rag] 第 ${page.page} 页转写提示：${result.notes.join('；')}`);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      page.ocrTried = true;
      console.error(`[rag] 第 ${page.page} 页转写失败：${String(error?.message || error).slice(0, 160)}`);
    }
  }
  if (apiKey && changed.length && index.model && index.model !== 'keyword') {
    try {
      const vectors = await embedMany(changed.map(page => page.text), apiKey,
        (finished, total) => onProgress?.(`正在补充教材向量 ${finished}/${total} 页…`, finished, total));
      changed.forEach((page, i) => { page.vector = vectors[i] ?? null; });
    } catch (error) {
      console.error(`[rag] 补充教材向量失败：${String(error?.message || error).slice(0, 160)}`);
    }
  }
  if (batch.length) await writeFile(indexFile, JSON.stringify(index), 'utf8');
  const remaining = index.pages.filter(page => !page.ocrTried && (page.textless || needsPageTranscription(page.text))).length;
  return { scanned: done, remaining };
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
  return index.pages.filter(p => !p.textless && !looksGarbledPage(p.text)).map(p => {
    const hay = p.text.toLowerCase();
    const hits = tokens.filter(t => hay.includes(t)).length;
    return { ...p, _score: hits, _hitTokens: hits };
  }).filter(p => p._score > 0).sort((a, b) => b._score - a._score);
}

// 索引质量：整本文字层大面积乱码时语义检索不可靠，调用方应先看这里，改用逐页读取。
export async function inspectTextbookIndex(indexFile) {
  let index;
  try { index = JSON.parse(await readFile(indexFile, 'utf8')); }
  catch { return { missing: true, pages: 0, garbled: 0, garbledRatio: 0 }; }
  const pages = Array.isArray(index.pages) ? index.pages : [];
  const garbled = pages.filter(page => !page.textless && looksGarbledPage(page.text)).length;
  return { missing: false, pages: pages.length, garbled, garbledRatio: pages.length ? garbled / pages.length : 0 };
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
      .filter(p => Array.isArray(p.vector) && !p.textless && !looksGarbledPage(p.text))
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