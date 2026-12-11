import { readdir, readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import { join, resolve, relative, extname, basename, dirname, sep } from 'node:path';

// 产物整理：把「一个产物」收进它自己的文件夹，图片和中间文件不再散落。
//   notes/<笔记>.md + 同目录图片  →  notes/<笔记>/<笔记>.md + notes/<笔记>/assets/<图片>
//   slides/<课件 stem>.*          →  slides/<stem>/<主文件> + slides/<stem>/.build/<中间文件>
//   videos/<视频 stem>.*          →  videos/<stem>/<视频与封面字幕>
// 只移动、不删除；每次整理把动作写进 outputs/.trash/organize-<时间戳>.json，可人工回退。

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const LATEX_BUILD = new Set(['.aux', '.log', '.nav', '.out', '.snm', '.toc', '.vrb', '.synctex', '.fls', '.fdb_latexmk', '.xdv', '.bcf', '.blg', '.bbl']);
const MAIN_EXT = new Set(['.pdf', '.tex', '.zip', '.pptx', '.html', '.mp4', '.png', '.jpg', '.jpeg', '.webp', '.svg']);

const exists = path => stat(path).then(() => true, () => false);
const isDir = path => stat(path).then(info => info.isDirectory(), () => false);

function inside(root, target) {
  const local = relative(root, target);
  return local === '' || (!local.startsWith('..') && !local.startsWith(sep) && !/^[a-zA-Z]:/.test(local));
}
function slug(name) {
  // 去掉 Windows 不允许的字符与结尾点号，保留中文。
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/[.\s]+$/, '').trim() || 'output';
}
function stemOf(name) {
  const extension = extname(name);
  return name.slice(0, name.length - extension.length);
}
function buildSuffix(name) {
  // .synctex.gz 这类双后缀单独判断。
  if (name.endsWith('.synctex.gz')) return '.synctex.gz';
  return extname(name).toLowerCase();
}

async function moveRecord(root, moves, from, to) {
  if (from === to) return false;
  if (!inside(root, from) || !inside(root, to)) return false;
  if (await exists(to)) return false; // 目标已存在就不覆盖，留给人看。
  await mkdir(dirname(to), { recursive: true });
  await rename(from, to);
  moves.push({ from: relative(root, from).split(sep).join('/'), to: relative(root, to).split(sep).join('/') });
  return true;
}

// 笔记：把被正文引用的同目录图片搬进 assets/ 并改写链接。Markdown 与 HTML 速查表都照顾到。
async function organizeNotes(root, moves) {
  const dir = join(root, 'notes');
  if (!await isDir(dir)) return 0;
  let bundles = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const extension = extname(entry.name).toLowerCase();
    const isMarkdown = extension === '.md';
    const isHtml = extension === '.html' || extension === '.htm';
    if (!isMarkdown && !isHtml) continue;
    const notePath = join(dir, entry.name);
    const text = await readFile(notePath, 'utf8');
    const rawTargets = isMarkdown
      ? [...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(match => match[1])
      : [...text.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)].map(match => match[1]);
    const images = [...new Set(rawTargets
      .filter(target => !/^(?:[a-z]+:|\/|#|data:)/i.test(target))
      .map(target => target.replace(/^\.\//, ''))
      .filter(target => !target.includes('/'))
      .filter(name => IMAGE_EXT.has(extname(name).toLowerCase())))];
    if (!images.length) continue;
    const folder = slug(stemOf(entry.name));
    const bundleDir = join(dir, folder);
    // 先搬图片到 assets/，再把笔记搬进目录并改写链接，全程无副本残留。
    let movedAny = false;
    for (const image of images) {
      const source = join(dir, image);
      if (!await exists(source)) continue;
      if (await moveRecord(root, moves, source, join(bundleDir, 'assets', image))) movedAny = true;
    }
    let rewritten = text;
    for (const image of images) rewritten = rewritten.split(`](${image})`).join(`](assets/${image})`).split(`](./${image})`).join(`](assets/${image})`);
    if (movedAny) {
      // 图片搬走后，文档本身也要进同一个目录，否则会出现「图片在文件夹里、文档在文件夹外」。
      await mkdir(bundleDir, { recursive: true });
      await rename(notePath, join(bundleDir, entry.name));
      if (rewritten !== text) await writeFile(join(bundleDir, entry.name), rewritten, 'utf8');
      moves.push({ from: `notes/${entry.name}`, to: `notes/${folder}/${entry.name}` });
    }
    if (movedAny) bundles += 1;
  }
  return bundles;
}

// 课件：同一 stem 的 pdf/tex/zip 收进一个目录，LaTeX 中间文件进 .build/。
// 「_源文件」「-source」这类后缀视为同一份课件的附件，与主文件同组；共享导言区不搬动。
const SHARED_SLIDE_FILES = new Set(['preamble', 'theme', 'common', 'shared', 'template']);
function slideKey(name) {
  return stemOf(name).replace(/[-_](?:源文件|源碼|source|src|srcfiles)$/i, '');
}
async function organizeSlides(root, moves) {
  const dir = join(root, 'slides');
  if (!await isDir(dir)) return 0;
  const groups = new Map();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const key = slideKey(entry.name);
    if (SHARED_SLIDE_FILES.has(key)) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry.name);
  }
  let bundles = 0;
  for (const [stem, names] of groups) {
    const main = names.filter(name => MAIN_EXT.has(buildSuffix(name)));
    const build = names.filter(name => LATEX_BUILD.has(buildSuffix(name)));
    if (!main.length && !build.length) continue;
    const folder = slug(stem);
    const bundleDir = join(dir, folder);
    for (const name of main) {
      if (await moveRecord(root, moves, join(dir, name), join(bundleDir, name))) bundles += 1;
    }
    for (const name of build) {
      if (await moveRecord(root, moves, join(dir, name), join(bundleDir, '.build', name))) bundles += 1;
    }
  }
  return bundles;
}

// 视频：mp4 与同名封面、字幕、图片收进一个目录。
async function organizeVideos(root, moves) {
  const dir = join(root, 'videos');
  if (!await isDir(dir)) return 0;
  const groups = new Map();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const base = basename(entry.name, extname(entry.name));
    const key = base.endsWith('-cover') ? base.slice(0, -6) : base;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry.name);
  }
  let bundles = 0;
  for (const [stem, names] of groups) {
    const folder = slug(stem);
    const bundleDir = join(dir, folder);
    for (const name of names) {
      if (await moveRecord(root, moves, join(dir, name), join(bundleDir, name))) bundles += 1;
    }
  }
  return bundles;
}

export async function organizeOutputs(outputsDir) {
  const root = resolve(outputsDir);
  const moves = [];
  const report = { notes: 0, slides: 0, videos: 0, moved: 0, journal: '' };
  report.notes = await organizeNotes(root, moves);
  report.slides = await organizeSlides(root, moves);
  report.videos = await organizeVideos(root, moves);
  report.moved = moves.length;
  if (moves.length) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const journal = join(root, '.build', 'organize', `${stamp}.json`);
    await mkdir(dirname(journal), { recursive: true });
    await writeFile(journal, `${JSON.stringify({ at: new Date().toISOString(), moves }, null, 2)}\n`);
    report.journal = relative(root, journal).split(sep).join('/');
  }
  return report;
}
