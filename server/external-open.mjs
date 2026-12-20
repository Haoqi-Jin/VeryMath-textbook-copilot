import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 找到本机的 Edge 后把它当成独立的阅读器启动。找不到 Edge 时退回系统默认程序，
// 不因为缺浏览器让“外部打开”完全失效。
function launch(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function edgeExecutables() {
  if (process.platform === 'win32') {
    return [
      process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      process.env.ProgramFiles && join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ].filter((value) => value && existsSync(value));
  }
  if (process.platform === 'darwin') return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].filter(existsSync);
  return [];
}

async function openDefault(url) {
  if (process.platform === 'win32') {
    await launch('cmd.exe', ['/d', '/s', '/c', 'start', '', url]);
  } else if (process.platform === 'darwin') {
    await launch('open', [url]);
  } else {
    await launch('xdg-open', [url]);
  }
}

export async function openInEdge(filePath, page) {
  const url = `${pathToFileURL(filePath).href}${Number.isInteger(page) && page > 0 ? `#page=${page}` : ''}`;
  if (process.platform === 'win32') {
    const edge = edgeExecutables()[0];
    if (edge) {
      try {
        await launch(edge, ['--new-window', url]);
        return 'edge';
      } catch { /* 找不到或被系统拦截时退回默认程序。 */ }
    }
    await openDefault(url);
    return 'default';
  }
  if (process.platform === 'darwin') {
    const edge = edgeExecutables()[0];
    if (edge) {
      try {
        await launch(edge, [url]);
        return 'edge';
      } catch { /* 同上 */ }
    }
    await openDefault(url);
    return 'default';
  }
  for (const command of ['microsoft-edge', 'microsoft-edge-stable', 'msedge']) {
    try {
      await launch(command, [url]);
      return 'edge';
    } catch { /* 继续尝试下一个可执行文件名。 */ }
  }
  await openDefault(url);
  return 'default';
}
