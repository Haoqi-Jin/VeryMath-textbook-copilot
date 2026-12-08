#!/usr/bin/env node
// 把某个 VS Code 聊天会话从一个工作区搬到另一个工作区。
//
// 背景：Copilot Chat 的会话按工作区存放，位置是
//   <User>/workspaceStorage/<hash>/
//     chatSessions/<sessionId>.jsonl          ← 会话正文
//     chatEditingSessions/<sessionId>/        ← 该会话的文件编辑记录
//     state.vscdb  (ItemTable 里的 chat.ChatSessionStore.index)  ← 会话列表索引
//     GitHub.copilot-chat/transcripts/<id>.jsonl                  ← 逐轮转写
//     GitHub.copilot-chat/debug-logs/<id>/                        ← 调试日志
//     GitHub.copilot-chat/memory-tool/memories/{repo,<base64 id>}/ ← 仓库/会话记忆
// 只复制 jsonl 而不改索引，历史列表里看不到；因此这里同时合并索引条目。
//
// 用法：
//   node scripts/migrate-chat-session.mjs \
//     --session 623eae11-3de5-4535-a93a-60402b3315ac \
//     --from "d:\vscode\C++" \
//     --to   "d:\aa\Optimization\VeryMath-textbook-copilot"
//
// 参数可以是工作区文件夹路径、workspaceStorage 下的 hash 目录名，或该目录的完整路径。
// 目标是“另一个工作区”，所以执行前必须把目标工作区在 VS Code 里关闭，否则
// 它退出时可能用内存里的旧索引覆盖 state.vscdb。
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, copyFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const USER_DIR = process.platform === 'win32'
  ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Code', 'User')
  : process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Code', 'User')
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Code', 'User');
const STORAGE_DIR = join(USER_DIR, 'workspaceStorage');
const INDEX_KEY = 'chat.ChatSessionStore.index';

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { sessions: [], from: '', to: '', dryRun: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) fail(`${arg} 需要一个值。`);
      i += 1;
      return value;
    };
    if (arg === '--session') options.sessions.push(...next().split(',').map(v => v.trim()).filter(Boolean));
    else if (arg === '--from') options.from = next();
    else if (arg === '--to') options.to = next();
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else fail(`未知参数：${arg}`);
  }
  return options;
}

// 把用户给的路径/哈希解析成 workspaceStorage 下的具体目录。
// 同一个文件夹可能对应多个 hash（URI 写法、盘符大小写变化都会另建一份），
// 所以命中多个候选时，用「哪个目录里有这些会话文件、而且最新」来判定。
async function resolveStorage(input, label, sessionIds = []) {
  if (!input) fail(`缺少 --${label} 参数。`);
  const candidates = [];
  if (existsSync(join(input, 'state.vscdb'))) candidates.push(resolve(input));
  if (existsSync(join(STORAGE_DIR, input, 'state.vscdb'))) candidates.push(join(STORAGE_DIR, input));
  if (!candidates.length) {
    // 按工作区文件夹路径匹配 workspace.json。URI 里是 %3A/%2B、正斜杠，
    // 用户输入可能是反斜杠和大小写不同的盘符，统一成「小写、正斜杠、去尾斜杠」再比。
    const normalize = value => decodeURIComponent(String(value))
      .replace(/^file:\/\//i, '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .toLowerCase();
    const wanted = normalize(resolve(input));
    for (const name of await readdir(STORAGE_DIR)) {
      const manifest = join(STORAGE_DIR, name, 'workspace.json');
      if (!existsSync(manifest)) continue;
      try {
        const parsed = JSON.parse(await readFile(manifest, 'utf8'));
        if (normalize(parsed.folder || '') === wanted) candidates.push(join(STORAGE_DIR, name));
      } catch { /* 坏掉的 workspace.json 跳过 */ }
    }
  }
  if (!candidates.length) {
    fail(`找不到与「${input}」对应的工作区存储。\n`
      + '  请先在 VS Code 里打开该文件夹一次，让它生成 workspaceStorage 目录；\n'
      + `  或直接传入 workspaceStorage 下的目录名（现位于 ${STORAGE_DIR}）。`);
  }
  if (candidates.length === 1) return candidates[0];

  // 多候选择一：含目标会话且会话文件最新的那个。
  const scored = [];
  for (const dir of candidates) {
    let newest = 0;
    for (const sessionId of sessionIds) {
      try { newest = Math.max(newest, (await stat(join(dir, 'chatSessions', `${sessionId}.jsonl`))).mtimeMs); }
      catch { /* 这个目录没有该会话 */ }
    }
    scored.push({ dir, newest });
  }
  scored.sort((a, b) => b.newest - a.newest);
  const picked = scored[0];
  if (picked.newest === 0) fail(`「${input}」对应 ${candidates.length} 个工作区存储，但都没有这些会话：\n  ${candidates.join('\n  ')}`);
  console.log(`提示：「${input}」对应 ${candidates.length} 个工作区存储，选用会话最新的 ${basename(picked.dir)}。`);
  return picked.dir;
}

function loadSqlite() {
  try {
    // Node 22.5+ 内置；VS Code 自带的 Electron 也提供。
    return require('node:sqlite').DatabaseSync;
  } catch {
    fail('当前 Node 不支持 node:sqlite，请用 Node 22.5 以上版本运行本脚本。');
  }
}

async function readIndex(storageDir) {
  const DatabaseSync = loadSqlite();
  const db = new DatabaseSync(join(storageDir, 'state.vscdb'), { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(INDEX_KEY);
    if (!row) return { version: 1, entries: {} };
    return JSON.parse(String(row.value));
  } finally { db.close(); }
}

async function writeIndex(storageDir, index) {
  const DatabaseSync = loadSqlite();
  const db = new DatabaseSync(join(storageDir, 'state.vscdb'));
  try {
    db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(JSON.stringify(index), INDEX_KEY);
  } finally { db.close(); }
}

async function sizeOf(path) {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return info.size;
    let total = 0;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      total += await sizeOf(join(path, entry.name));
    }
    return total;
  } catch { return 0; }
}

const mb = bytes => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

const options = parseArgs(process.argv.slice(2));
if (options.help || !options.sessions.length) {
  console.log('用法：node scripts/migrate-chat-session.mjs --session <id[,id]> --from <源工作区> --to <目标工作区> [--dry-run] [--force]');
  process.exit(options.help ? 0 : 1);
}

const source = await resolveStorage(options.from, 'from', options.sessions);
const target = await resolveStorage(options.to, 'to', []);
if (source === target) fail('源和目标指向同一个工作区。');

console.log(`源  ：${source}`);
console.log(`目标：${target}`);
console.log(`会话：${options.sessions.join(', ')}`);
if (options.dryRun) console.log('（dry-run：只检查不改动）\n');

// 1) 目标不能在 VS Code 中打开：否则它退出时会用内存里的旧索引覆盖我们写的内容。
const lock = join(target, '..', `${basename(target)}.lock`);
if (existsSync(join(target, 'vscode-lock')) || existsSync(lock)) {
  console.log('提示：检测到锁文件，请确认目标工作区已在 VS Code 中关闭。');
}

// 2) 目标索引先读出来，逐条检查，再决定是否写回。
const targetIndex = await readIndex(target);
const sourceIndex = await readIndex(source);
const pending = [];
for (const sessionId of options.sessions) {
  const sessionFile = join(source, 'chatSessions', `${sessionId}.jsonl`);
  if (!existsSync(sessionFile)) fail(`源里没有 ${sessionId}.jsonl，检查会话 ID 是否正确。`);
  if (!sourceIndex.entries?.[sessionId]) console.log(`警告：源索引里没有 ${sessionId} 的条目，只复制正文。`);
  const already = Boolean(targetIndex.entries?.[sessionId]);
  if (already && !options.force) {
    console.log(`跳过 ${sessionId}：目标里已有这条会话（加 --force 覆盖）。`);
    continue;
  }
  pending.push({ sessionId, already });
}

if (!pending.length) { console.log('\n没有需要迁移的会话。'); process.exit(0); }

// 3) 备份目标索引，出事可以直接还原。
if (!options.dryRun) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await copyFile(join(target, 'state.vscdb'), join(target, `state.vscdb.bak-${stamp}`));
  console.log(`\n已备份目标 state.vscdb → state.vscdb.bak-${stamp}`);
}

for (const { sessionId, already } of pending) {
  console.log(`\n—— ${sessionId}${already ? '（覆盖）' : ''}`);
  const jobs = [
    { from: join(source, 'chatSessions', `${sessionId}.jsonl`), to: join(target, 'chatSessions', `${sessionId}.jsonl`), label: '会话正文' },
    { from: join(source, 'GitHub.copilot-chat', 'transcripts', `${sessionId}.jsonl`), to: join(target, 'GitHub.copilot-chat', 'transcripts', `${sessionId}.jsonl`), label: '逐轮转写' },
    { from: join(source, 'GitHub.copilot-chat', 'debug-logs', sessionId), to: join(target, 'GitHub.copilot-chat', 'debug-logs', sessionId), label: '调试日志' },
    { from: join(source, 'chatEditingSessions', sessionId), to: join(target, 'chatEditingSessions', sessionId), label: '编辑记录' },
  ];
  for (const job of jobs) {
    if (!existsSync(job.from)) continue;
    const bytes = await sizeOf(job.from);
    console.log(`  ${job.label}：${mb(bytes)}`);
    if (!options.dryRun) {
      await mkdir(join(job.to, '..'), { recursive: true });
      await cp(job.from, job.to, { recursive: true, force: true });
    }
  }
  const entry = sourceIndex.entries?.[sessionId];
  if (entry) {
    console.log(`  索引条目：${entry.title || '(无标题)'}`);
    if (!options.dryRun) {
      targetIndex.entries = { ...(targetIndex.entries || {}), [sessionId]: entry };
    }
  }
}

// 4) 仓库记忆与会话记忆：跨工作区仍然有用，但默认不覆盖目标已有内容。
if (!options.dryRun) {
  const memoRoot = join(source, 'GitHub.copilot-chat', 'memory-tool', 'memories');
  const repoMemo = join(memoRoot, 'repo');
  if (existsSync(repoMemo)) {
    for (const name of await readdir(repoMemo)) {
      const to = join(target, 'GitHub.copilot-chat', 'memory-tool', 'memories', 'repo', name);
      if (existsSync(to) && !options.force) { console.log(`\n记忆 ${name}：目标已存在，跳过`); continue; }
      await mkdir(join(to, '..'), { recursive: true });
      await cp(join(repoMemo, name), to, { recursive: true, force: true });
      console.log(`\n记忆 ${name}：已复制到目标 repo 记忆`);
    }
  }
  for (const sessionId of options.sessions) {
    const encoded = Buffer.from(sessionId).toString('base64url');
    const from = join(memoRoot, encoded);
    if (!existsSync(from)) continue;
    const to = join(target, 'GitHub.copilot-chat', 'memory-tool', 'memories', encoded);
    await mkdir(join(to, '..'), { recursive: true });
    await cp(from, to, { recursive: true, force: true });
    console.log(`会话记忆：已复制 ${encoded.slice(0, 12)}…`);
  }
}

if (!options.dryRun) {
  await writeIndex(target, targetIndex);
  console.log('\n索引已更新。');
}

console.log('\n完成。在 VS Code 中打开目标工作区，聊天历史里应能看到这条会话。');
console.log('注意：会话正文是执行本脚本时的快照；源会话之后新增的消息需要重新运行本脚本更新（记得加 --force）。');
