// 产物资料库：直接对着 outputs 目录读文件。
//
// 与 state.json 里登记的 artifacts 互补：artifacts 是"这一轮生成了什么"的元数据，
// 这里回答"课程文件夹里到底有哪些文件"——包括模型用工具直接写、没登记进 JSON 的产物。
// 因此列表以文件系统为准，不猜测来源。
//
// 安全边界：所有路径都被限制在 <courseDir>/outputs 内，且只接受用 / 分隔的相对路径。
// 删除一律软删除到 outputs/.trash/<时间戳>/，不直接 unlink。
import { readdir, stat, mkdir, rename, readFile } from 'node:fs/promises';
import { organizeOutputs } from './output-bundles.mjs';
import { extname, join, resolve, sep, isAbsolute } from 'node:path';
import { getCoursePaths, getStorageInfo, listCourses } from './course-store.mjs';
import { findVaultNote, openVaultNote, writeVaultNote, obsidianSubdir } from './obsidian-tools.mjs';

// 内部目录：编译/解析缓存与回收站本身不出现在资料库列表里。
const HIDDEN_DIRS = new Set(['.build', '.rag', '.trash']);

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

// 只接受 outputs 内的相对路径；拒绝绝对路径、反斜杠、空段与 ..
function normalizeRelative(value) {
  if (typeof value !== 'string' || !value) fail(400, '文件路径不能为空。');
  if (value.includes('\\') || value.includes('\0') || isAbsolute(value)) fail(400, '文件路径不正确。');
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) fail(400, '文件路径不正确。');
  if (HIDDEN_DIRS.has(parts[0])) fail(400, '这是应用内部目录，不能在资料库中操作。');
  return parts.join('/');
}

function inside(root, target) {
  const absoluteRoot = resolve(root);
  const absoluteTarget = resolve(target);
  return absoluteTarget === absoluteRoot || absoluteTarget.startsWith(absoluteRoot + sep);
}

async function outputsRoot(courseId) {
  const { outputsDir } = await getCoursePaths(courseId);
  await mkdir(outputsDir, { recursive: true });
  return outputsDir;
}

// 把一个产物的图片、源文件与中间文件收进它自己的文件夹；动作写进 .build/organize/ 记录。
export async function organizeCourseOutputs(courseId) {
  return organizeOutputs(await outputsRoot(courseId));
}

function kindOf(name) {
  switch (extname(name).toLowerCase()) {
    case '.md': return 'markdown';
    case '.pdf': return 'pdf';
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.webp':
    case '.gif':
    case '.svg': return 'image';
    case '.mp4':
    case '.webm':
    case '.mov': return 'video';
    case '.json': return 'data';
    case '.tex':
    case '.zip': return 'source';
    default: return 'other';
  }
}

// 递归列文件；符号链接不跟随，避免用链接把目录外的内容带进列表。
async function walk(root, relative = '') {
  const directory = relative ? join(root, relative) : root;
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (HIDDEN_DIRS.has(entry.name)) continue;
      files.push(...await walk(root, nextRelative));
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const info = await stat(join(root, nextRelative));
      files.push({
        path: nextRelative,
        name: entry.name,
        folder: relative || '.',
        kind: kindOf(entry.name),
        size: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
    } catch {
      // 文件在遍历过程中被删除/占用时跳过，不让整个列表失败。
    }
  }
  return files;
}

export async function listOutputs(courseId) {
  const root = await outputsRoot(courseId);
  const files = await walk(root);
  files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return { files, total: files.length };
}

// 软删除：移动到 outputs/.trash/<时间戳>/<原相对路径>，保留目录结构便于人工找回。
export async function deleteOutput(courseId, relativePath) {
  const relative = normalizeRelative(relativePath);
  const root = await outputsRoot(courseId);
  const target = resolve(root, relative);
  if (!inside(root, target)) fail(400, '文件路径不正确。');
  let info;
  try { info = await stat(target); } catch { fail(404, '这个文件已经不存在了。'); }
  if (!info.isFile()) fail(400, '只能删除文件。');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const trashTarget = join(root, '.trash', stamp, relative);
  await mkdir(resolve(trashTarget, '..'), { recursive: true });
  await rename(target, trashTarget);
  return { path: relative, trash: `.trash/${stamp}/${relative}` };
}

// 最近删除：列出 .trash 下的文件。trashPath 是相对 .trash 的路径（含时间戳目录）。
export async function listTrash(courseId) {
  const root = await outputsRoot(courseId);
  const trashRoot = join(root, '.trash');
  try {
    await stat(trashRoot);
  } catch {
    return { files: [] };
  }
  const files = (await walk(trashRoot)).map(file => ({
    ...file,
    trashPath: file.path,
    // 去掉 <时间戳>/ 前缀后就是原本的相对路径，用于提示恢复到哪。
    originalPath: file.path.split('/').slice(1).join('/'),
    deletedAt: file.path.split('/')[0],
  })).sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  return { files };
}

function normalizeTrashPath(value) {
  if (typeof value !== 'string' || !value) fail(400, '要恢复的文件不能为空。');
  if (value.includes('\\') || value.includes('\0') || isAbsolute(value)) fail(400, '文件路径不正确。');
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) fail(400, '文件路径不正确。');
  return parts.join('/');
}

// 恢复：默认回到删除时的原位置；目标已存在时拒绝，避免静默覆盖用户文件。
export async function restoreOutput(courseId, trashPath, toPath) {
  const trashRelative = normalizeTrashPath(trashPath);
  const original = trashRelative.split('/').slice(1).join('/');
  if (!original) fail(400, '回收站里没有这个文件。');
  const targetRelative = toPath ? normalizeRelative(toPath) : normalizeRelative(original);
  const root = await outputsRoot(courseId);
  const source = resolve(root, '.trash', trashRelative);
  const target = resolve(root, targetRelative);
  const trashRoot = resolve(root, '.trash');
  if (!inside(trashRoot, source) || !inside(root, target) || inside(trashRoot, target)) fail(400, '文件路径不正确。');
  let info;
  try { info = await stat(source); } catch { fail(404, '回收站里没有这个文件。'); }
  if (!info.isFile()) fail(400, '只能恢复文件。');
  try {
    await stat(target);
    fail(409, '目标位置已经有同名文件，先改名再恢复。');
  } catch (error) {
    if (error.status) throw error;
  }
  await mkdir(resolve(target, '..'), { recursive: true });
  await rename(source, target);
  return { path: targetRelative, from: `.trash/${trashRelative}` };
}

// 资料库里的 Markdown 一键进 Obsidian：
//   - Vault 里已有同名笔记就直接打开，避免同一篇文章存两份；
//   - 没有就复制到 <Vault>/VeryMath/<课程>/notes/ 再打开。
// 打开失败不算错误：文件已经可用，只是 Obsidian 没运行或没启用 CLI。
function safeSegment(value) {
  return String(value || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

export async function openOutputInObsidian(courseId, relativePath) {
  const relative = normalizeRelative(relativePath);
  if (!/\.md$/i.test(relative)) fail(400, '只有 Markdown 笔记可以在 Obsidian 中打开。');
  const root = await outputsRoot(courseId);
  const source = resolve(root, relative);
  if (!inside(root, source)) fail(400, '文件路径不正确。');
  let info;
  try { info = await stat(source); } catch { fail(404, '这个文件已经不存在了。'); }
  if (!info.isFile()) fail(400, '只能打开文件。');

  const { settings } = await getStorageInfo();
  const vaultPath = settings.agent?.obsidianVault || '';
  if (!vaultPath) fail(400, '尚未绑定 Obsidian Vault。请到「工作区设置 → Obsidian 笔记」填写 Vault 目录。');

  const fileName = relative.split('/').at(-1);
  const existing = await findVaultNote(vaultPath, fileName);
  if (existing) {
    const opened = await openVaultNote(vaultPath, existing);
    return { vaultPath, relative: `${obsidianSubdir}/${existing}`, copied: false, ...opened };
  }

  const content = await readFile(source, 'utf8');
  const course = (await listCourses()).find(item => item.id === courseId);
  const folder = safeSegment(course?.title) || '课程';
  const vaultRelative = await writeVaultNote(vaultPath, `${folder}/notes/${fileName}`, content);
  const opened = await openVaultNote(vaultPath, `${folder}/notes/${fileName}`);
  return { vaultPath, relative: vaultRelative, copied: true, ...opened };
}

export async function renameOutput(courseId, fromPath, toPath) {
  const from = normalizeRelative(fromPath);
  const to = normalizeRelative(toPath);
  if (from === to) fail(400, '新名字和原来一样。');
  const root = await outputsRoot(courseId);
  const source = resolve(root, from);
  const target = resolve(root, to);
  if (!inside(root, source) || !inside(root, target)) fail(400, '文件路径不正确。');
  let info;
  try { info = await stat(source); } catch { fail(404, '这个文件已经不存在了。'); }
  if (!info.isFile()) fail(400, '只能重命名文件。');
  if (extname(target).toLowerCase() !== extname(source).toLowerCase()) fail(400, '重命名时不要改变文件扩展名。');
  try {
    await stat(target);
    fail(409, '目标位置已经有同名文件。');
  } catch (error) {
    if (error.status) throw error;
  }
  await mkdir(resolve(target, '..'), { recursive: true });
  await rename(source, target);
  return { from, to };
}
