#!/usr/bin/env node
// 把最新构建产物同步进已解包的 Electron 应用目录（asar: false，所以是明文目录）。
//
// 用途：改完前端/后端后不必整包重新打包，几秒就能让 release 里的 exe 用上新代码。
// 限制：只同步 dist / server / shared。若改了 package.json 的依赖或 electron-builder
//       配置，仍需跑 npm run desktop:pack:win 做完整打包。

import { cp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

// dist 用镜像模式（清掉带 hash 的旧 bundle）；其余用覆盖模式（保留其它运行时文件）。
// skills 也要同步：Skill 的 SKILL.md 与 Beamer 模板是运行时读取的，不同步会让打包版
// 找不到 skills/video/SKILL.md 而把「讲解视频」判为未配置。
const targets = [
  { source: 'dist', mirror: true },
  { source: 'server', mirror: false },
  { source: 'shared', mirror: false },
  { source: 'desktop', mirror: false },
  { source: 'skills', mirror: false },
];

// 运行中覆盖文件会让 Electron 加载到半新半旧的资源，因此直接拒绝同步。
function runningAppProcesses() {
  if (process.platform !== 'win32') return [];
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq VeryMath.exe', '/NH'], { encoding: 'utf8' });
    return output.includes('VeryMath.exe') ? ['VeryMath.exe'] : [];
  } catch {
    return [];
  }
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function findAppRoot() {
  if (process.env.VERYMATH_APP_DIR) return resolve(process.env.VERYMATH_APP_DIR);
  const candidates = process.platform === 'win32'
    ? ['release/win-unpacked']
    : ['release/mac-arm64', 'release/mac', 'release/mac-universal'];
  const found = candidates
    .map(candidate => join(projectRoot, candidate))
    .find(candidate => existsSync(join(candidate, 'resources', 'app', 'package.json')));
  if (!found) {
    fail(`找不到已解包的应用目录，试过：\n  ${candidates.map(c => join(projectRoot, c)).join('\n  ')}\n`
      + '可设置 VERYMATH_APP_DIR 环境变量指定。');
  }
  return found;
}

async function countFiles(directory) {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    total += entry.isDirectory() ? await countFiles(join(directory, entry.name)) : 1;
  }
  return total;
}

const appDir = join(findAppRoot(), 'resources', 'app');
console.log(`目标：${appDir}`);

const running = runningAppProcesses();
if (running.length) {
  fail(`${running.join(', ')} 正在运行。请先完全退出应用（关闭窗口后确认任务管理器里已无 VeryMath.exe），再重新执行同步。`);
}

for (const { source, mirror } of targets) {
  const sourceDir = join(projectRoot, source);
  if (!existsSync(sourceDir)) fail(`缺少 ${source}/，请先运行 npm run build。`);
  const targetDir = join(appDir, source);
  const before = existsSync(targetDir) ? await countFiles(targetDir) : 0;
  await cp(sourceDir, targetDir, { recursive: true, force: true });
  if (mirror) {
    const keep = new Set(await readdir(sourceDir));
    for (const entry of await readdir(targetDir, { withFileTypes: true })) {
      if (!keep.has(entry.name)) await rm(join(targetDir, entry.name), { recursive: true, force: true });
    }
  }
  const after = await countFiles(targetDir);
  const note = mirror && before !== after ? `（原 ${before}）` : '';
  console.log(`✓ ${source.padEnd(7)} → ${after} 个文件${note}`);
}

console.log('完成。若 VeryMath 正在运行，请关闭后重新打开。');
