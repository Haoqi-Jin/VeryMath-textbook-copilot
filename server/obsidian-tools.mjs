// Obsidian 联动工具。
//
// 产品决定：Vault 就是 Obsidian 正在读的那个普通文件夹，产物直接写进去，
// 不做"先写本地再导出一份"。因此这里有两套动作：
//   - 写文件：直接写盘（快、无需 Obsidian 运行），路径限制在 Vault 下的 VeryMath/ 内。
//   - 语义操作（打开、搜索、移动）：走官方 CLI，因为移动/改名需要 Obsidian 更新内部双链。
//
// CLI 不可用（Obsidian 没开）时，写文件仍然成功，只是打开/搜索会给出可读的失败原因。
import { spawn } from 'node:child_process';
import { mkdir, writeFile, access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';

const CLI_TIMEOUT = 20_000;
const PROBE_TIMEOUT = 5_000;
const SUBDIR = 'VeryMath';

function runObsidian(args, timeout = CLI_TIMEOUT) {
  return new Promise((resolveResult, reject) => {
    // Windows 上官方入口是 Obsidian.com（GUI 子系统，不弹控制台）。
    const command = process.platform === 'win32' ? 'Obsidian.com' : 'obsidian';
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Obsidian 命令超过 ${Math.round(timeout / 1000)} 秒未返回，可能未在运行。`));
    }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      clearTimeout(timer);
      reject(new Error(`无法调用 Obsidian 命令（${error.code || error.message}）。请确认已安装并在设置中启用命令行接口。`));
    });
    child.on('exit', code => {
      clearTimeout(timer);
      const output = (stdout || stderr).trim();
      if (code === 0) resolveResult(output);
      else reject(new Error(output.slice(0, 400) || `Obsidian 命令退出代码 ${code}。`));
    });
  });
}

// 状态接口会被频繁调用（打开设置、刷新），探测结果缓存 45 秒，避免反复拉起进程。
let probeCache = { at: 0, value: null };

export async function probeObsidian({ fresh = false } = {}) {
  if (!fresh && probeCache.value && Date.now() - probeCache.at < 45_000) return probeCache.value;
  let value;
  try {
    const output = await runObsidian(['vault'], PROBE_TIMEOUT);
    const vault = /^name\s+(.+)$/im.exec(output)?.[1]?.trim() || '';
    const path = /^path\s+(.+)$/im.exec(output)?.[1]?.trim() || '';
    value = { running: true, vault, path, message: vault ? `Obsidian 正在运行：${vault}` : 'Obsidian 在运行，但没有返回 Vault 信息。' };
  } catch (error) {
    value = { running: false, vault: '', path: '', message: `未能连接 Obsidian：${error.message}` };
  }
  probeCache = { at: Date.now(), value };
  return value;
}

// 只允许写在 <vault>/VeryMath 内：防止模型把任意路径传给 Vault 目录。
function safeTarget(vaultPath, subPath) {
  const root = resolve(vaultPath, SUBDIR);
  const target = resolve(root, String(subPath || '').replace(/^[/\\]+/, ''));
  if (target !== root && !target.startsWith(root + sep)) throw new Error('只能写入 Vault 下的 VeryMath 目录。');
  return target;
}

async function readableDir(path) {
  try { await access(path, constants.R_OK); return true; } catch { return false; }
}

export function createObsidianTools(options) {
  const getVault = options?.getVault || (() => '');

  const obsidianNote = defineTool({
    name: 'obsidian_note',
    label: '保存到 Obsidian',
    description: '把笔记或资料写入用户的 Obsidian Vault（VeryMath 子目录），或让 Obsidian 打开、搜索已有笔记。'
      + '参数：action（write 写文件 | open 打开笔记 | search 搜索 | list 列出已保存笔记）、'
      + 'path（write/open 时的 Vault 内相对路径，会自动放在 VeryMath/ 下，例如 "工程数学/矩阵乘法.md"）、'
      + 'content（write 时的 Markdown 正文）、query（search 时的关键词）。'
      + '写文件不需要 Obsidian 正在运行；open/search 需要 Obsidian 在运行且启用了命令行接口。',
    parameters: Type.Object({
      action: Type.Union([Type.Literal('write'), Type.Literal('open'), Type.Literal('search'), Type.Literal('list')],
        { description: '动作类型' }),
      path: Type.Optional(Type.String({ description: 'Vault 内相对路径，相对 VeryMath/ 目录' })),
      content: Type.Optional(Type.String({ description: 'Markdown 正文（action=write 时必填）' })),
      query: Type.Optional(Type.String({ description: '搜索关键词（action=search 时必填）' })),
    }),
    execute: async (_toolCallId, params) => {
      const vaultPath = getVault();
      if (!vaultPath) {
        return {
          content: [{ type: 'text', text: '尚未配置 Obsidian Vault 路径。请提示用户在工作区设置的「Agent 配置」里填写 Vault 目录。' }],
          isError: true,
        };
      }
      const action = params.action;

      if (action === 'write') {
        const raw = String(params.content || '');
        if (!raw.trim()) return { content: [{ type: 'text', text: 'content 不能为空。' }], isError: true };
        if (!String(params.path || '').trim()) return { content: [{ type: 'text', text: 'path 不能为空，例如 "工程数学/矩阵乘法.md"。' }], isError: true };
        try {
          const target = safeTarget(vaultPath, params.path);
          if (!/\.md$/i.test(target)) throw new Error('Obsidian 笔记需要 .md 扩展名。');
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, raw, 'utf8');
          const relativePath = relative(resolve(vaultPath), target).split(sep).join('/');
          return {
            content: [{
              type: 'text',
              text: `已写入 Obsidian：${relativePath}（${raw.length} 字符）。`
                + '用户可在 Obsidian 中直接看到这篇笔记；如需打开，用 action=open 并传同样的 path。',
            }],
            details: { path: target, relativePath, chars: raw.length },
          };
        } catch (error) {
          return { content: [{ type: 'text', text: `写入 Obsidian 失败：${error.message}` }], isError: true };
        }
      }

      if (action === 'list') {
        const root = resolve(vaultPath, SUBDIR);
        if (!(await readableDir(root))) return { content: [{ type: 'text', text: `Vault 下还没有 ${SUBDIR} 目录，尚未保存过任何笔记。` }] };
        try {
          const names = await readdir(root, { recursive: true, withFileTypes: true });
          const files = names.filter(entry => entry.isFile() && /\.md$/i.test(entry.name))
            .map(entry => relative(root, join(entry.parentPath || entry.path || root, entry.name)).split(sep).join('/'))
            .slice(0, 200);
          return {
            content: [{ type: 'text', text: files.length ? `${SUBDIR}/ 下共 ${files.length} 篇笔记：\n${files.join('\n')}` : `${SUBDIR}/ 下还没有笔记。` }],
            details: { count: files.length },
          };
        } catch (error) {
          return { content: [{ type: 'text', text: `列出笔记失败：${error.message}` }], isError: true };
        }
      }

      if (action === 'open') {
        const sub = String(params.path || '').trim();
        if (!sub) return { content: [{ type: 'text', text: 'path 不能为空。' }], isError: true };
        try {
          // CLI 的 path 是 Vault 相对路径。
          const vaultRelative = `${SUBDIR}/${sub.replace(/^[/\\]+/, '')}`;
          const output = await runObsidian(['open', `path=${vaultRelative}`]);
          return { content: [{ type: 'text', text: `已在 Obsidian 中打开：${vaultRelative}${output ? `\n${output}` : ''}` }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `无法在 Obsidian 中打开：${error.message}` }], isError: true };
        }
      }

      // search
      const query = String(params.query || '').trim();
      if (!query) return { content: [{ type: 'text', text: 'query 不能为空。' }], isError: true };
      try {
        const output = await runObsidian(['search', `query=${query}`, `path=${SUBDIR}`]);
        return { content: [{ type: 'text', text: output ? `在 Obsidian 的 ${SUBDIR}/ 中搜索「${query}」：\n${output}` : `「${query}」在 ${SUBDIR}/ 下没有匹配。` }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Obsidian 搜索失败：${error.message}` }], isError: true };
      }
    },
  });

  return [obsidianNote];
}

export const obsidianSubdir = SUBDIR;
export { isAbsolute };

// —— 供 HTTP 接口复用：资料库里的 Markdown 一键「在 Obsidian 中打开」 ——
// 工具层由模型调用，下面三个函数由按钮调用，共用同一套路径限制。

// 把 Markdown 写到 <vault>/VeryMath/<subPath>，返回 Vault 内相对路径。
export async function writeVaultNote(vaultPath, subPath, content) {
  const target = safeTarget(vaultPath, subPath);
  if (!/\.md$/i.test(target)) throw new Error('Obsidian 笔记需要 .md 扩展名。');
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return relative(resolve(vaultPath), target).split(sep).join('/');
}

// 让 Obsidian 打开笔记。失败不抛错：文件已经写好了，调用方只需要转述原因。
export async function openVaultNote(vaultPath, subPath) {
  const vaultRelative = `${SUBDIR}/${String(subPath || '').replace(/^[/\\]+/, '')}`;
  try {
    await runObsidian(['open', `path=${vaultRelative}`]);
    return { opened: true, message: `已在 Obsidian 中打开 ${vaultRelative}。` };
  } catch (error) {
    return { opened: false, message: `笔记已就绪（${vaultRelative}），但未能让 Obsidian 打开：${error.message}` };
  }
}

// 在 VeryMath/ 下按文件名找同名笔记（忽略大小写），返回相对 VeryMath 的路径。
export async function findVaultNote(vaultPath, fileName) {
  const root = resolve(vaultPath, SUBDIR);
  if (!(await readableDir(root))) return '';
  const wanted = fileName.toLowerCase();
  async function walk(directory, prefix) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return ''; }
    for (const entry of entries) {
      // 跳过 Obsidian 自己的配置目录，避免命中插件或模板里的同名文件。
      if (entry.isDirectory() && entry.name === '.obsidian') continue;
      const next = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const found = await walk(join(directory, entry.name), next);
        if (found) return found;
      } else if (entry.name.toLowerCase() === wanted) {
        return next;
      }
    }
    return '';
  }
  return walk(root, '');
}
