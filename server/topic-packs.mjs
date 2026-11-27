// 外部专题包：把任意第三方的 skill 目录（SKILL.md + references/ + scripts/）
// 注册成当前用户可用的“专题”。典型用例是 OSTEP 这类自带讲解规则的外部教材包。
//
// 与内置 Skill 的区别：
//   - 内置 Skill 绑定课程任务的产出格式（课件/图谱/视频），有固定 UI 入口。
//   - 专题包是“知识领域的讲解规则”，按需读取，不占用工具按钮，也不改课程产物流程。
// 因此这里只做两件事：验证目录合法、解析出标题与简介供模型判断是否需要使用。
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

const MAX_PACKS = 20;
const MAX_FIELD = 500;

// SKILL.md 用 YAML frontmatter 描述自己；这里只取 name 与 description，
// 不为两个字段引入完整 YAML 解析器。
function parseFrontmatter(text) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    let value = pair[2].trim();
    // 支持单双引号包裹，以及 > / | 这类块标量的一行摘要。
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/^[>|][+-]?\s*/, '');
    fields[pair[1]] = value;
  }
  return fields;
}

export async function inspectTopicPack(rawPath) {
  const path = resolve(String(rawPath || '').trim());
  let info;
  try { info = await stat(path); }
  catch { throw new Error('这个路径不存在或无法访问。'); }
  if (!info.isDirectory()) throw new Error('专题包需要指向一个目录，而不是单个文件。');
  const skillPath = join(path, 'SKILL.md');
  let text;
  try { text = await readFile(skillPath, 'utf8'); }
  catch { throw new Error('这个目录里没有 SKILL.md，不是有效的专题包。'); }
  const fields = parseFrontmatter(text);
  // 目录里额外的辅助资源只做计数，用于在 UI 上给用户一个“这包有多重”的直观印象。
  let references = 0;
  let scripts = 0;
  for (const [name, counter] of [['references', 'references'], ['scripts', 'scripts']]) {
    try {
      const entries = await readdir(join(path, name), { withFileTypes: true });
      const count = entries.filter(entry => entry.isFile()).length;
      if (counter === 'references') references = count; else scripts = count;
    } catch { /* 目录可选 */ }
  }
  return {
    id: String(fields.name || path.split(sep).pop() || 'topic-pack').slice(0, 80),
    name: String(fields.name || path.split(sep).pop() || '专题包').slice(0, 80),
    title: String(fields.title || fields.name || path.split(sep).pop() || '专题包').slice(0, 80),
    description: String(fields.description || '（这个专题包没有写 description）').slice(0, MAX_FIELD),
    path,
    skillPath,
    references,
    scripts,
  };
}

export async function inspectTopicPacks(paths) {
  const list = Array.isArray(paths) ? paths.slice(0, MAX_PACKS) : [];
  const packs = [];
  for (const path of list) {
    try { packs.push(await inspectTopicPack(path)); }
    catch { /* 失效路径不该让整个设置读不出来 */ }
  }
  return packs;
}

// 注入给模型的说明：只给“这是什么、什么时候用、去哪里读”，
// 不把 SKILL.md 全文塞进提示，避免每次对话都消耗大量上下文。
export function topicPackInstructions(packs) {
  if (!packs.length) return '';
  const lines = packs.map(pack =>
    `- ${pack.title}（${pack.name}）：${pack.description}\n  规则文件：${pack.skillPath}`
    + (pack.references ? `\n  参考资料目录：${join(pack.path, 'references')}（${pack.references} 个文件）` : '')
    + (pack.scripts ? `\n  脚本目录：${join(pack.path, 'scripts')}（${pack.scripts} 个文件）` : ''));
  return `
外部专题包（用户自行注册的知识领域讲解包）：
${lines.join('\n')}
使用规则：只有当用户问题明确落在某个专题包的领域内（例如问操作系统调度、分页、并发）时，才先用 read 读取该包的 SKILL.md，然后严格按其规则与引用要求作答。这些包可能要求联网取原文或运行脚本，按包内说明执行；取不到就说明取不到，不要凭记忆补全。与当前主教材无关时不要提及这些包。`;
}

export const topicPackLimits = { max: MAX_PACKS };
