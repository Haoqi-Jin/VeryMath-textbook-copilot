// GitHub 只读工具。
//
// 为什么单独做一个工具而不是让模型抓网页：GitHub 的网页是动态渲染的，抓下来常常只有
// 一堆导航；而 REST API 能给出确定的结构（目录项、文件内容、默认分支），并且带 token
// 时有每分钟 5000 次的额度。这里是纯只读：不提供写入、删除、建 issue 等任何能力。
//
// 约定：
//   - token 只从环境变量读取，不进日志、不回显。
//   - 单次返回内容有上限，避免把整个仓库塞进上下文。
//   - 仓库可省略为 owner/repo；也接受完整 https URL。
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';

const API = 'https://api.github.com';
const MAX_FILE_CHARS = 40_000;
const MAX_ENTRIES = 200;
const TIMEOUT = 20_000;

function token() {
  return process.env.GITHUB_PERSONAL_ACCESS_TOKEN || process.env.GITHUB_TOKEN || '';
}

function parseRepo(raw) {
  const text = String(raw || '').trim().replace(/\.git$/i, '');
  if (!text) throw new Error('请给出仓库，例如 owner/repo。');
  const urlMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/?#]+)/i.exec(text);
  const slug = urlMatch ? `${urlMatch[1]}/${urlMatch[2]}` : text;
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) throw new Error('仓库格式应为 owner/repo，例如 torvalds/linux。');
  return slug;
}

function decodeContent(payload) {
  if (typeof payload.content !== 'string') return '';
  if (payload.encoding === 'base64') return Buffer.from(payload.content, 'base64').toString('utf8');
  return payload.content;
}

async function requestOnce(path, key) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'VeryMath/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (key) headers.Authorization = `Bearer ${key}`;
  return fetch(`${API}${path}`, { headers, signal: AbortSignal.timeout(TIMEOUT) });
}

// token 可能是过期或占位值。401 时降级为匿名请求：公开仓库仍可读，
// 只是额度从 5000/h 降到 60/h。这样即使用户配置有误，工具也不会整个失效。
let anonymousFallback = false;

async function api(path) {
  const key = token();
  let response = await requestOnce(path, anonymousFallback ? '' : key);
  if (response.status === 401 && key) {
    anonymousFallback = true;
    console.error('[github] token 被拒绝（401），本次降级为匿名访问。请检查 GITHUB_PERSONAL_ACCESS_TOKEN。');
    response = await requestOnce(path, '');
  }
  const text = await response.text();
  if (!response.ok) {
    let detail = '';
    try { detail = JSON.parse(text).message || ''; } catch { detail = text.slice(0, 200); }
    if (response.status === 404) throw new Error('仓库或路径不存在，也可能是私有仓库但未配置有效 token。');
    if (response.status === 403) throw new Error(`GitHub 拒绝访问（可能是速率限制）：${detail || '请稍后再试或配置有效 token。'}`);
    if (response.status === 401) throw new Error('GitHub 认证失败，匿名访问也被拒绝，请检查网络或稍后重试。');
    throw new Error(`GitHub 返回 ${response.status}：${detail || '未知错误'}`);
  }
  try { return JSON.parse(text); }
  catch { throw new Error('GitHub 返回内容无法解析。'); }
}

export function createGithubTools() {
  const githubRepo = defineTool({
    name: 'github_repo',
    label: '读取 GitHub 仓库',
    description: '只读访问 GitHub 公开仓库（私有仓库需配置 GITHUB_PERSONAL_ACCESS_TOKEN）。'
      + '用于核对真实源码、README、目录结构，而不是凭记忆复述。'
      + '参数：repo（owner/repo 或完整地址）、path（文件或目录路径，留空表示仓库根目录）、ref（分支或标签，留空用默认分支）。'
      + 'path 指向目录时列出条目；指向文件时返回内容（可截断）。不支持写入、删除、提交。',
    parameters: Type.Object({
      repo: Type.String({ description: '仓库，例如 remzi-arpacidusseau/ostep-code' }),
      path: Type.Optional(Type.String({ description: '文件或目录路径，留空为根目录' })),
      ref: Type.Optional(Type.String({ description: '分支或标签，留空用默认分支' })),
    }),
    execute: async (_toolCallId, params) => {
      let slug;
      try { slug = parseRepo(params.repo); }
      catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }

      const path = String(params.path || '').replace(/^\/+|\/+$/g, '');
      const ref = params.ref ? String(params.ref).trim() : '';
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
      try {
        // 先取仓库信息：拿到默认分支与简介，顺便验证可访问性。
        const repo = await api(`/repos/${slug}`);
        const contents = await api(`/repos/${slug}/contents/${path ? encodeURI(path) : ''}${query}`);

        if (Array.isArray(contents)) {
          const entries = contents.slice(0, MAX_ENTRIES).map(entry =>
            `${entry.type === 'dir' ? '📁' : '📄'} ${entry.path}${entry.type === 'file' ? ` (${entry.size} B)` : ''}`);
          const more = contents.length > MAX_ENTRIES ? `\n…还有 ${contents.length - MAX_ENTRIES} 项未列出` : '';
          return {
            content: [{
              type: 'text',
              text: `仓库：${repo.full_name}${repo.private ? '（私有）' : ''}\n默认分支：${repo.default_branch}`
                + `${ref ? `，当前读取 ref：${ref}` : ''}\n星标：${repo.stargazers_count}　最近推送：${repo.pushed_at}`
                + `${repo.description ? `\n简介：${repo.description}` : ''}`
                + `\n\n目录 ${path || '/'} 共 ${contents.length} 项：\n${entries.join('\n')}${more}`,
            }],
            details: { repo: repo.full_name, type: 'dir', count: contents.length },
          };
        }

        const body = decodeContent(contents);
        const truncated = body.length > MAX_FILE_CHARS;
        return {
          content: [{
            type: 'text',
            text: `仓库：${repo.full_name}　文件：${contents.path}${ref ? `（ref ${ref}）` : ''}　大小：${contents.size} B`
              + `\n原文链接：${contents.html_url}\n\n`
              + body.slice(0, MAX_FILE_CHARS)
              + (truncated ? `\n\n（内容已截断，共 ${body.length} 字符。需要完整文件请分段读取或直接看原文链接。）` : ''),
          }],
          details: { repo: repo.full_name, type: 'file', path: contents.path, chars: body.length, truncated },
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取 GitHub 失败：${error.message}` }], isError: true };
      }
    },
  });

  return [githubRepo];
}
