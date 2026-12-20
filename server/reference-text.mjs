import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { delimiter, join, posix } from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { openPromise } from 'yauzl';
import WordExtractor from 'word-extractor';

const execute = promisify(execFile);
// 外部程序（pdftoppm / tesseract）在扫描资料里会被并发调用很多次：单次超时按页大小放宽到 5 分钟，
// 同时限制同时运行的数量，避免整批资料一起把 CPU 占满后互相拖到超时。
const toolTimeout = Math.max(30_000, Number(process.env.REFERENCE_TOOL_TIMEOUT_MS) || 300_000);
const toolConcurrency = Math.max(1, Math.min(4, Number(process.env.REFERENCE_TOOL_CONCURRENCY) || 2));
let freeSlots = toolConcurrency;
const waiting = [];
function acquire() {
  if (freeSlots > 0) { freeSlots -= 1; return Promise.resolve(); }
  return new Promise(done => waiting.push(done));
}
function release() {
  const next = waiting.shift();
  if (next) next();
  else freeSlots += 1;
}
async function command(name, args, signal) {
  await acquire();
  const started = Date.now();
  try {
    return (await execute(name, args, { signal, timeout: toolTimeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`缺少 ${name} 程序，请安装后重新提取。`);
    if (signal?.aborted) throw signal.reason;
    // 诊断信息要留下「为什么失败」：被杀（超时）、退出码、stderr，都写进错误并落日志，
    // 以前只留一句 Command failed，事后完全查不出原因。
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const reasons = [];
    if (error.killed) reasons.push(`运行 ${seconds} 秒后被终止（超时上限 ${Math.round(toolTimeout / 1000)} 秒）`);
    else if (typeof error.code === 'number') reasons.push(`退出码 ${error.code}`);
    if (error.signal) reasons.push(`信号 ${error.signal}`);
    const stderr = String(error.stderr || '').trim();
    if (stderr) reasons.push(stderr.slice(0, 300));
    const detail = `${name} 处理失败：${reasons.join('；') || error.message}`;
    console.error(`[reference-text] ${detail}｜参数 ${args.join(' ')}`);
    throw new Error(detail);
  } finally {
    release();
  }
}
// 单页的渲染与识别偶发失败（瞬时占用、杀毒软件锁文件），重试一次往往就过；
// 中止信号优先，不要在用户取消后再重试。
async function attempt(times, action) {
  let lastError;
  for (let index = 0; index < times; index += 1) {
    try {
      return await action(index);
    } catch (error) {
      lastError = error;
      if (index + 1 >= times) break;
      await new Promise(done => setTimeout(done, 600 * (index + 1)));
    }
  }
  throw lastError;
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
// ---- 本地程序查找 ----
// Tesseract / poppler 的 Windows 安装包默认不写进 PATH，直接调名字会 ENOENT；
// 这里按「PATH 优先，再查常见安装目录」解析，找不到就返回 null，由调用方降级。
function toolCandidates(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const directories = process.platform === 'win32'
    ? [
        join(process.env.ProgramFiles || 'C:\\Program Files', 'Tesseract-OCR'),
        join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tesseract-OCR'),
        join(process.env.LOCALAPPDATA || '', 'Programs', 'Tesseract-OCR'),
        ...(process.env.PATH || '').split(delimiter).filter(Boolean),
      ]
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/opt/local/bin'];
  return [...new Set([name, ...directories.filter(Boolean).map(directory => join(directory, exe))])];
}

let tesseractStatus;
let tesseractProbe;
let pdftoppmProbe;
// 中文语言包不写进 Tesseract 安装目录（Program Files 需要管理员权限），改用 --tessdata-dir 指向这里。
// Windows 上优先 ProgramData：那是纯 ASCII 路径，而 Tesseract 5 的 MinGW 构建遇到中文路径会报
// “Cannot convert character sequence”，用户目录带中文名时只能靠这一份。
function extraTessdataDirs() {
  const dataHome = (process.env.COURSE_COPILOT_HOME || join(homedir(), '.course-copilot'))
    .replace(/^~(?=\/|$)/, homedir());
  const dirs = [];
  if (process.platform === 'win32' && process.env.ProgramData) {
    dirs.push(join(process.env.ProgramData, 'VeryMath', 'tessdata'));
  }
  dirs.push(join(dataHome, 'tools', 'tessdata'));
  return [...new Set(dirs)];
}

async function listLanguages(executable, tessdataDir, signal) {
  const args = ['--list-langs'];
  if (tessdataDir) args.push('--tessdata-dir', tessdataDir);
  const output = await command(executable, args, signal);
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

// 探测一次并缓存：可用时返回 { path, language, tessdataDir, message }，不可用返回 null。
// 优先用系统自带语言数据；系统缺少中文时退到个人/共享目录里的语言包。
async function probeTesseract(signal) {
  const extras = extraTessdataDirs();
  const hasChinese = language => language === 'chi_sim' || language === 'chi_tra';
  for (const candidate of toolCandidates('tesseract')) {
    let systemLanguages;
    try { systemLanguages = await listLanguages(candidate, '', signal); }
    catch {
      if (signal?.aborted) throw signal.reason;
      continue; // 换下一个候选位置继续找。
    }
    if (systemLanguages.some(hasChinese)) {
      const chosen = ['chi_sim', 'chi_tra', 'eng'].filter(language => systemLanguages.includes(language));
      tesseractStatus = { path: candidate, language: chosen.join('+'), tessdataDir: '', message: '' };
      return tesseractStatus;
    }
    // 系统只有英文：看看额外语言包目录里有没有中文。
    for (const extra of extras) {
      let extraLanguages = [];
      try { extraLanguages = await listLanguages(candidate, extra, signal); } catch { continue; }
      const chosenExtra = ['chi_sim', 'chi_tra', 'eng'].filter(language => extraLanguages.includes(language));
      if (chosenExtra.some(hasChinese)) {
        tesseractStatus = { path: candidate, language: chosenExtra.join('+'), tessdataDir: extra, message: '' };
        return tesseractStatus;
      }
    }
    tesseractStatus = {
      path: candidate, language: systemLanguages.includes('eng') ? 'eng' : '', tessdataDir: '',
      message: '当前文字识别语言为英语；中文扫描资料需要安装 Tesseract 中文语言数据（chi_sim 或 chi_tra）。',
    };
    return tesseractStatus;
  }
  tesseractStatus = null;
  return null;
}

// 缓存「探测过程」而不只是结果：并发页面会同时触发探测，缓存 Promise 才保证只探一次，
// 也避免后到的调用方读到还没写入的空结果（以前这里会误报「缺少 pdftoppm 程序」）。
async function detectTesseract(signal) {
  if (tesseractStatus !== undefined) return tesseractStatus;
  tesseractProbe ||= probeTesseract(signal).catch(error => {
    tesseractProbe = undefined;
    throw error;
  });
  return tesseractProbe;
}

// pdftoppm 同样常见于 PATH 之外（例如 MiKTeX 或 Homebrew 自己的 bin 目录）。
let pdftoppmPath;
async function detectPdftoppm() {
  pdftoppmProbe ||= (async () => {
    for (const candidate of toolCandidates('pdftoppm')) {
      try {
        await command(candidate, ['-v']);
        pdftoppmPath = candidate;
        return candidate;
      } catch { /* 换下一个候选位置继续找。 */ }
    }
    pdftoppmPath = '';
    return '';
  })();
  return pdftoppmProbe;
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

// 视觉模型遇到真正空白的页面，有时不回空串，而是回一句「这张图片是空白页，没有文字…」。
// 那句话不是正文：辅助资料与教材索引都不该把它存进去，这里识别出来当作「没有文字」。
function blankPageReply(text) {
  if (!text || text.length > 500) return false;
  return /(?:图片|图像|页面|扫描|这页|整页)[^。！？\n]{0,20}(?:空白|空无|没有任何|没有可见|未包含|不含)/.test(text)
    || /\b(?:completely\s+)?blank\b|\bno (?:visible |readable )?(?:text|content)\b|\bempty page\b/i.test(text);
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
        if (text) return blankPageReply(text) ? { text: '', blank: true } : { text };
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

// 判断一页文字是否需要视觉转写（辅助资料用）：
// 1) 文字层几乎为空（纯扫描页）；或
// 2) 文字层存在但中文占比过低——扫描版的隐藏 OCR 层常见此特征（公式乱码、符号堆积）。
// 教材另有 needsPageTranscription：只看文字层是否为空，数学/英文教材的公式页不能算扫描页。
export function needsVisionText(text) {
  const compact = String(text || '').replace(/\s/g, '');
  if (compact.length < 30) return true;
  const cjkCount = (compact.match(/[\u4e00-\u9fff]/g) || []).length;
  return cjkCount / compact.length < VISION_CJK_RATIO;
}

// 供教材等其它流程复用：解析 ChatECNU key（环境变量优先，其次 auth.json）。
export async function visionApiKey() { return resolveReferenceApiKey(); }

// 转写一页 PDF 扫描页：优先视觉模型（公式保留为 LaTeX），失败回退本地 Tesseract。
// 返回 { text, source: 'vl' | 'ocr' | '', notes }；notes 是给用户看的失败/降级说明。
export async function transcribePdfPage({ pdfPath, page, apiKey, signal }) {
  const notes = [];
  let recognized = '';
  let source = '';
  let language;
  let blank = false;
  const temporary = await mkdtemp(join(tmpdir(), 'course-page-'));
  try {
    if (apiKey) {
      const image = join(temporary, `page-${page}-vl`);
      const raster = await detectPdftoppm();
      if (!raster) notes.push(`第 ${page} 页视觉模型不可用：缺少 pdftoppm 程序，无法把页面渲染成图片。`);
      else try {
        await command(raster, ['-f', String(page), '-l', String(page), '-singlefile', '-r', '200', '-png', pdfPath, image], signal);
        const vl = await transcribeImageWithVL(image + '.png', apiKey, signal);
        if (vl?.text) { recognized = vl.text; source = 'vl'; }
        else if (vl?.blank) { blank = true; notes.push(`第 ${page} 页看起来是空白页，没有可转写的文字。`); }
        else if (vl?.error) notes.push(`第 ${page} 页视觉模型不可用，回退本地 OCR：${vl.error}`);
      } catch (error) {
        notes.push(`第 ${page} 页视觉模型异常，回退本地 OCR：${String(error.message).slice(0, 160)}`);
      }
    }
    if (!recognized && !blank) {
      language = await detectTesseract(signal);
      if (language?.message) notes.push(language.message);
      if (!language?.language) {
        notes.push(`第 ${page} 页未能转写：视觉模型不可用，本地也没有可用的 Tesseract 与语言数据。`);
      } else {
        const raster = await detectPdftoppm();
        if (!raster) throw new Error('缺少 pdftoppm 程序，无法把扫描页转成图片后识别。');
        const image = join(temporary, `page-${page}-ocr`);
        const ocrArgs = [image + '.png', 'stdout', '-l', language.language];
        if (language.tessdataDir) ocrArgs.push('--tessdata-dir', language.tessdataDir);
        recognized = await attempt(2, async () => {
          await command(raster, ['-f', String(page), '-l', String(page), '-singlefile', '-scale-to', '2200', '-png', pdfPath, image], signal);
          return (await command(language.path, ocrArgs, signal)).trim();
        });
        if (recognized) source = 'ocr';
      }
    }
    if (!recognized && language?.language) notes.push(`第 ${page} 页未识别到文字。`);
    return { text: recognized, source, notes };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

// 转写一张图片（选区截图、辅助资料里的图片）：视觉模型优先，失败回退本地 Tesseract。
// 返回 { text, source: 'vl' | 'ocr' | '', notes, blank }。
export async function transcribeImageFile({ imagePath, apiKey, signal }) {
  const notes = [];
  let text = '';
  let source = '';
  let blank = false;
  if (apiKey) {
    const vl = await transcribeImageWithVL(imagePath, apiKey, signal);
    if (vl?.text) { text = vl.text; source = 'vl'; }
    else if (vl?.blank) { blank = true; notes.push('图片看起来是空白，没有可识别的文字。'); }
    else if (vl?.error) notes.push(`视觉模型转写不可用，已回退本地 OCR：${vl.error}`);
  }
  if (!text && !blank) {
    const tesseract = await detectTesseract(signal);
    if (tesseract?.language) {
      const args = [imagePath, 'stdout', '-l', tesseract.language];
      if (tesseract.tessdataDir) args.push('--tessdata-dir', tesseract.tessdataDir);
      text = (await command(tesseract.path, args, signal)).trim();
      if (text) source = 'ocr';
      if (tesseract.message) notes.push(tesseract.message);
    } else {
      notes.push('视觉模型不可用，且本地没有可用的 Tesseract 与语言数据，未能识别图片中的文字。');
    }
  }
  return { text, source, notes, blank };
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
  } else if (format === 'doc') {
    // 旧版 Word 二进制格式（OLE）无法当 zip 读取，交给纯 JS 解析器提取正文。
    let body;
    try {
      body = (await new WordExtractor().extract(path)).getBody();
    } catch (error) {
      throw new Error(`无法读取这个 DOC 文件：${error instanceof Error ? error.message : '格式不受支持'}。可先用 Word 另存为 DOCX 再导入。`);
    }
    signal.throwIfAborted();
    const paragraphs = body.replace(/\r\n?/g, '\n').split(/\n\s*\n|\n/).map(text => text.trim()).filter(Boolean);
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
    let apiKey;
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
          const needsVision = needsVisionText(text);
          if (needsVision) {
            if (ocr) {
              const result = await transcribePdfPage({ pdfPath: path, page: number, apiKey, signal });
              text = result.text;
              source = result.source || 'text';
              notes.push(...result.notes);
            } else needsOcr = true;
          }
          results[index] = { page: number, text, source };
          page.cleanup();
          onProgress?.(index + 1, pdf.numPages);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pdf.numPages) }, () => worker()));
      for (const entry of results) if (entry) pages.push(entry);
      warnings.push(...new Set(notes));
    } finally {
      signal.removeEventListener('abort', abort);
      await loading.destroy();
    }
  } else if (['png', 'jpg', 'jpeg', 'webp'].includes(format)) {
    if (ocr) {
      const result = await transcribeImageFile({ imagePath: path, apiKey: await resolveReferenceApiKey(), signal });
      warnings.push(...result.notes);
      add({ page: 1, text: result.text, source: result.source || 'ocr' }, 1);
      if (!result.text && !result.blank) warnings.push('图片中未识别到文字。');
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
