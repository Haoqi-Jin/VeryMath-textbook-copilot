import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, posix } from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { openPromise } from 'yauzl';

const execute = promisify(execFile);
async function command(name, args, signal) {
  try { return (await execute(name, args, { signal, timeout: 120000, maxBuffer: 32 * 1024 * 1024 })).stdout; }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error(`缺少 ${name} 程序，请安装后重新提取。`);
    if (signal.aborted) throw signal.reason;
    throw new Error(`${name} 处理失败：${String(error.stderr || error.message).slice(0, 400)}`);
  }
}
function xmlText(xml) {
  return [...xml.matchAll(/<(?:w|a):t(?:\s[^>]*)?>([\s\S]*?)<\/(?:w|a):t>/g)].map(match => match[1]
    .replace(/&#x([\da-f]+);/gi, (_, number) => String.fromCodePoint(parseInt(number, 16)))
    .replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')).join('');
}
async function readOfficeXml(path, format, signal) {
  const archive = await openPromise(path);
  const files = new Map();
  try {
    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      const needed = format === 'docx' ? entry.fileName === 'word/document.xml'
        : ['ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels'].includes(entry.fileName)
        || /^ppt\/slides\/[^/]+\.xml$/.test(entry.fileName);
      if (!needed) continue;
      if (entry.uncompressedSize > 32 * 1024 * 1024) throw new Error('资料正文过大，请拆分文件后重新导入。');
      const stream = await archive.openReadStreamPromise(entry);
      const abort = () => stream.destroy(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > 32 * 1024 * 1024) throw new Error('资料正文过大，请拆分文件后重新导入。');
          chunks.push(chunk);
        }
        files.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
      } finally {
        signal.removeEventListener('abort', abort);
        stream.destroy();
      }
    }
  } finally { archive.close(); }
  signal.throwIfAborted();
  return filename => {
    if (!files.has(filename)) throw new Error(`资料缺少 ${filename}，请重新导出文件后导入。`);
    return files.get(filename);
  };
}
async function ocrLanguage(signal) {
  const output = await command('tesseract', ['--list-langs'], signal);
  const languages = output.split(/\r?\n/).map(line => line.trim());
  const chosen = ['chi_sim', 'chi_tra', 'eng'].filter(language => languages.includes(language));
  if (!chosen.length) throw new Error('Tesseract 尚未安装中文或英文语言数据。');
  return { value: chosen.join('+'), message: chosen.some(language => language.startsWith('chi_')) ? '' : '当前文字识别语言为英语；中文扫描资料需要安装 Tesseract 中文语言数据。' };
}

// ---- 多模态转写（视觉模型）----
// 用 ChatECNU 的多模态模型（ecnu-plus 支持图像理解）把扫描页转写为带 LaTeX 的 Markdown，
// 替代 tesseract：对中文 + 公式混排效果显著更好。计 credits。
const VL_BASE = 'https://chat.ecnu.edu.cn/open/api/v1';
const VL_MODEL = process.env.REFERENCE_VL_MODEL || 'ecnu-plus';
// 中文占比低于该值即视为「疑似扫描页」，改用视觉模型转写（0~1）。
const VISION_CJK_RATIO = Number(process.env.REFERENCE_CJK_RATIO) || 0.4;
const VL_PROMPT = '你是教材扫描页转写助手。请把这张页面图片转写为 Markdown 正文，'
  + '数学公式一律用 LaTeX 表示（行内 $...$，独立公式 $$...$$），矩阵用 \\begin{matrix} 等环境。'
  + '保留标题层级、段落与表格结构，不要翻译，不要总结，不要输出图片以外的任何说明文字。'
  + '无法辨认的个别字符用 ? 代替，不要臆造内容。';

async function resolveReferenceApiKey() {
  if (process.env.CHATECNU_API_KEY) return process.env.CHATECNU_API_KEY;
  const home = process.env.COURSE_COPILOT_HOME || join(homedir(), '.course-copilot');
  try {
    const auth = JSON.parse(await readFile(join(home.replace(/^~(?=\/|$)/, homedir()), 'agent', 'auth.json'), 'utf8'));
    const key = auth?.custom?.key;
    if (typeof key === 'string' && key.trim()) return key.trim();
  } catch { /* 交给调用方处理 */ }
  return null;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

// 把一张本地 PNG 交给视觉模型转写为 Markdown/LaTeX。失败返回 { error }（由调用方决定是否回落 tesseract）。
// 429（并发上限）与 5xx 退避重试：本流程并发度贴着账号并发上限，与用户同时提问很容易撞上。
async function transcribeImageWithVL(imagePath, apiKey, signal, retries = 3) {
  if (!apiKey) return null;
  const base64 = (await readFile(imagePath)).toString('base64');
  let last = '视觉模型未返回内容';
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(`${VL_BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: VL_MODEL,
          stream: false,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: VL_PROMPT },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } },
            ],
          }],
        }),
        signal,
      });
      if (res.ok) {
        const body = await res.json();
        const text = (body?.choices?.[0]?.message?.content || '').trim();
        if (text) return { text };
        last = '视觉模型未返回内容';
        continue;
      }
      last = `HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) {
        return { error: `HTTP ${res.status} ${(await res.text()).slice(0, 160)}` };
      }
      await delay((res.status === 429 ? 4000 : 2000) * (attempt + 1), signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      last = String(error?.message || error).slice(0, 160);
      await delay(2000 * (attempt + 1), signal);
    }
  }
  return { error: last };
}

export async function extractReferenceText({ path, format, ocr, signal, onProgress }) {
  const pages = [];
  const warnings = [];
  let needsOcr = false;
  const add = (entry, total) => { pages.push(entry); onProgress(pages.length, total); };
  signal.throwIfAborted();
  if (['txt', 'md'].includes(format)) {
    const text = await readFile(path, 'utf8');
    const paragraphs = text.split(/\n\s*\n/).filter(value => value.trim());
    paragraphs.forEach((text, index) => add({ paragraph: index + 1, text: text.trim(), source: 'text' }, paragraphs.length));
  } else if (format === 'docx') {
    const readXml = await readOfficeXml(path, format, signal);
    const xml = readXml('word/document.xml');
    const paragraphs = [...xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)].map(match => xmlText(match[0])).filter(text => text.trim());
    paragraphs.forEach((text, index) => add({ paragraph: index + 1, text, source: 'text' }, paragraphs.length));
    if (!pages.length) warnings.push('文档中未提取到正文。');
  } else if (format === 'pptx') {
    const readXml = await readOfficeXml(path, format, signal);
    const presentation = readXml('ppt/presentation.xml');
    const relationships = readXml('ppt/_rels/presentation.xml.rels');
    const targets = new Map([...relationships.matchAll(/<Relationship\b[^>]*>/g)].map(([tag]) => {
      const id = /\bId="([^"]+)"/.exec(tag)?.[1];
      const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
      return [id, target];
    }));
    const files = [...presentation.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"[^>]*>/g)].map(([, id]) => {
      const target = targets.get(id);
      if (!target) throw new Error('幻灯片目录缺少对应的页面文件。');
      const file = posix.normalize(target.startsWith('/') ? target.slice(1) : 'ppt/' + target);
      if (!/^ppt\/slides\/[^/]+\.xml$/.test(file)) throw new Error('幻灯片页面路径无效。');
      return file;
    });
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      const xml = readXml(file);
      const text = [...xml.matchAll(/<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g)].map(match => xmlText(match[0])).join('\n');
      add({ slide: index + 1, text, source: 'text' }, files.length);
    }
    if (pages.some(page => !page.text.trim())) warnings.push('部分幻灯片没有文字层，可导出为 PDF 后识别。');
  } else if (format === 'pdf') {
    const root = new URL('../node_modules/pdfjs-dist/', import.meta.url);
    const loading = getDocument({
      data: new Uint8Array(await readFile(path)), cMapUrl: new URL('cmaps/', root).href, cMapPacked: true,
      standardFontDataUrl: new URL('standard_fonts/', root).href, wasmUrl: new URL('wasm/', root).href, isEvalSupported: false, useSystemFonts: true
    });
    const abort = () => { void loading.destroy().catch(() => { }); };
    signal.addEventListener('abort', abort, { once: true });
    let language;
    let apiKey;
    const temporary = await mkdtemp(join(tmpdir(), 'course-reference-'));
    if (ocr) apiKey = await resolveReferenceApiKey();
    try {
      const pdf = await loading.promise;
      const results = new Array(pdf.numPages);
      // 并发转写扫描页（受 ChatECNU 每模型并发上限 3 约束），顺序写回 results
      const CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.REFERENCE_OCR_CONCURRENCY) || 3));
      let cursor = 0;
      const notes = [];
      const worker = async () => {
        while (true) {
          const index = cursor++;
          if (index >= pdf.numPages) return;
          const number = index + 1;
          signal.throwIfAborted();
          const page = await pdf.getPage(number);
          let text = '';
          try {
            const content = await page.getTextContent();
            text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
          } catch (error) { notes.push(`第 ${number} 页文字提取失败：${error.message}`); }
          let source = 'text';
          // 判断该页是否需要 OCR/视觉转写：
          // 1) 文字层几乎为空（纯扫描页）；或
          // 2) 文字层存在但中文占比过低——扫描版的隐藏 OCR 层常见此特征（公式乱码、符号堆积）。
          const compact = text.replace(/\s/g, '');
          const cjkCount = (compact.match(/[\u4e00-\u9fff]/g) || []).length;
          const cjkRatio = compact.length ? cjkCount / compact.length : 0;
          const needsVision = compact.length < 30 || (compact.length >= 30 && cjkRatio < VISION_CJK_RATIO);
          if (needsVision) {
            if (ocr) {
              let recognized = '';
              // 优先用视觉模型转写（公式用 LaTeX，质量更好）
              if (apiKey) {
                const image = join(temporary, `page-${number}-vl`);
                try {
                  await command('pdftoppm', ['-f', String(number), '-l', String(number), '-singlefile', '-r', '200', '-png', path, image], signal);
                  const vl = await transcribeImageWithVL(image + '.png', apiKey, signal);
                  if (vl?.text) { recognized = vl.text; source = 'vl'; }
                  else if (vl?.error) notes.push(`第 ${number} 页视觉模型不可用，回退本地 OCR：${vl.error}`);
                } catch (error) {
                  notes.push(`第 ${number} 页视觉模型异常，回退本地 OCR：${String(error.message).slice(0, 160)}`);
                }
              }
              // 回退：本地 tesseract
              if (!recognized) {
                language ||= await ocrLanguage(signal);
                const image = join(temporary, `page-${number}-ocr`);
                await command('pdftoppm', ['-f', String(number), '-l', String(number), '-singlefile', '-scale-to', '2200', '-png', path, image], signal);
                recognized = (await command('tesseract', [image + '.png', 'stdout', '-l', language.value], signal)).trim();
                if (recognized) source = 'ocr';
              }
              if (!recognized) notes.push(`第 ${number} 页未识别到文字。`);
              text = recognized;
            } else needsOcr = true;
          }
          results[index] = { page: number, text, source };
          page.cleanup();
          onProgress(index + 1, pdf.numPages);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pdf.numPages) }, () => worker()));
      for (const entry of results) if (entry) pages.push(entry);
      warnings.push(...notes);
      if (language?.message) warnings.push(language.message);
    } finally {
      signal.removeEventListener('abort', abort);
      await loading.destroy();
      await rm(temporary, { recursive: true, force: true });
    }
  } else if (['png', 'jpg', 'jpeg', 'webp'].includes(format)) {
    if (ocr) {
      let text = '';
      let source = 'ocr';
      const apiKey = await resolveReferenceApiKey();
      if (apiKey) {
        const vl = await transcribeImageWithVL(path, apiKey, signal);
        if (vl?.text) { text = vl.text; source = 'vl'; }
        else if (vl?.error) warnings.push(`视觉模型转写不可用，已回退本地 OCR：${vl.error}`);
      }
      if (!text) {
        const language = await ocrLanguage(signal);
        text = (await command('tesseract', [path, 'stdout', '-l', language.value], signal)).trim();
        if (language.message) warnings.push(language.message);
      }
      add({ page: 1, text, source }, 1);
      if (!text) warnings.push('图片中未识别到文字。');
    } else { needsOcr = true; add({ page: 1, text: '', source: 'text' }, 1); }
  }
  signal.throwIfAborted();
  return { pages, needsOcr, warnings, extractedAt: new Date().toISOString() };
}

export function searchReferenceText(index, query) {
  const normalize = value => value.normalize('NFKC').replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1').replace(/\s+/g, ' ').trim();
  const needle = normalize(query).toLocaleLowerCase();
  if (!needle) return [];
  const hits = [];
  for (const entry of index.pages) {
    const text = normalize(entry.text);
    const lower = text.toLocaleLowerCase();
    let start = 0;
    while (start < text.length) {
      const match = lower.indexOf(needle, start);
      if (match < 0) break;
      const from = Math.max(0, match - 110), to = Math.min(text.length, match + needle.length + 170);
      hits.push({
        page: entry.page, slide: entry.slide, paragraph: entry.paragraph, source: entry.source,
        snippet: text.slice(from, to), matchStart: match - from, matchLength: needle.length
      });
      start = to;
    }
  }
  return hits;
}
