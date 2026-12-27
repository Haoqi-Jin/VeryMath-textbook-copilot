import type { SkillEvent, SkillInfo, SkillRequest, ThinkingLevel } from './types';

export type AgentProvider = string;

// 外部专题包：一个带 SKILL.md 的目录，注册后供 Agent 按领域读取。
export interface TopicPackInfo {
  id: string;
  name: string;
  title: string;
  description: string;
  path: string;
  skillPath: string;
  references: number;
  scripts: number;
}

// Obsidian Vault 连接状态：vault 为空表示未配置。
export interface ObsidianInfo {
  vault: string;
  ready: boolean;
  running?: boolean;
  subdir: string;
  message: string;
}

// 联网与外部工具的真实可用性（本地探测，不依赖模型自述）。
export interface WebToolInfo {
  tool: string;
  ready: boolean;
  message: string;
  entry?: string;
}

// 模型能力：思维档位和图片输入由后端按模型声明计算，前端只展示模型真正支持的选项。
export interface AgentModel {
  id: string;
  name: string;
  isDefault: boolean;
  thinkingLevels: ThinkingLevel[];
  input: ('text' | 'image')[];
}

export interface AgentStatus {
  connected: boolean;
  phase: 'connected' | 'not-configured' | 'disconnected';
  name: string;
  message: string;
  provider: AgentProvider;
  providers: { id: AgentProvider; name: string }[];
  models: AgentModel[];
  config: {
    provider: AgentProvider; model: string; baseUrl: string;
    providerConfigs: Record<string, { baseUrl: string; model: string }>; skillPaths: Record<string, string>
  };
  skills: (Omit<SkillInfo, 'available'> & { path: string | null; configured: boolean })[];
  topicPacks?: TopicPackInfo[];
  obsidian?: ObsidianInfo;
  webTools?: { search: WebToolInfo; fetch: WebToolInfo };
  busy: boolean;
  latex?: { engine: string; version: string; missing: string[]; preferredMathFonts: boolean; ready: boolean; message: string };
  modelNote: string;
}

async function responseError(response: Response): Promise<Error> {
  try {
    const body = await response.json() as { error?: string };
    if (typeof body.error === 'string') return new Error(body.error);
  } catch {
    // 非 JSON 错误页面仍然给出能读懂的提示。
  }
  return new Error(`请求失败（${response.status}），请稍后重试。`);
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw await responseError(response);
  return response.json() as Promise<T>;
}

export function getSkills(signal?: AbortSignal): Promise<SkillInfo[]> {
  return getJson('/api/skills', signal);
}

export function getAgentStatus(signal?: AbortSignal): Promise<AgentStatus> {
  return getJson('/api/agent/status', signal);
}

async function agentAction(action: string, value: unknown = {}, method = 'POST'): Promise<AgentStatus> {
  const response = await fetch(`/api/agent/${action}`, {
    method,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  if (!response.ok) throw await responseError(response);
  return response.json() as Promise<AgentStatus>;
}

export const configureProvider = (config: { provider?: string; apiKey?: string; baseUrl?: string; model?: string; skillPaths?: Record<string, string>; topicPacks?: string[]; obsidianVault?: string }) => agentAction('configure', config);
export const saveAgentConfig = configureProvider;

// 主动探测 Obsidian 进程（清理缓存后重新跑一次 CLI），返回刷新后的完整状态。
export const probeObsidian = () => agentAction('obsidian');

export async function listModels(providerId: string): Promise<AgentModel[]> {
  const response = await fetch(`/api/agent/models?provider=${encodeURIComponent(providerId)}`);
  if (!response.ok) throw await responseError(response);
  return response.json();
}

export function skillsFromStatus(status: AgentStatus): SkillInfo[] {
  return [
    { id: 'chat', title: '自由提问', description: '围绕教材提问，接着讨论上一轮内容。', available: status.connected },
    ...status.skills.map(({ id, title, description, configured, templates }) => ({ id, title, description, templates, available: status.connected && configured })),
  ];
}

export async function runSkill(
  request: SkillRequest,
  onEvent: (event: SkillEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch('/api/agent/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request), signal,
  });
  if (!response.ok) throw await responseError(response);
  if (!response.body) throw new Error('没有收到 Coding Agent 返回的内容。');
  if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
    throw new Error('Coding Agent 返回格式不正确，请检查服务端接入。');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let completed = false;
  let queuedText = '';
  let queuedThinking = '';
  let textTimer: ReturnType<typeof setTimeout> | undefined;
  let lastProgress = '';
  function flushText() {
    clearTimeout(textTimer); textTimer = undefined;
    if (queuedThinking) {
      const content = queuedThinking; queuedThinking = '';
      if (!signal.aborted) onEvent({ type: 'thinking', content });
    }
    if (!queuedText) return;
    const content = queuedText; queuedText = '';
    if (!signal.aborted) onEvent({ type: 'text', content });
  }
  function deliver(line: string) {
    if (!line.trim() || completed) return;
    let event: SkillEvent;
    try {
      event = JSON.parse(line) as SkillEvent;
    } catch {
      throw new Error('Coding Agent 返回内容无法读取，请检查接口输出。');
    }
    if (!event || !['progress', 'text', 'thinking', 'artifact', 'action', 'done', 'stopped', 'error'].includes(event.type)) {
      throw new Error('Coding Agent 返回了无法识别的内容。');
    }
    if (event.type === 'text') {
      queuedText += event.content;
      lastProgress = '';
      textTimer ??= setTimeout(flushText, 50);
      return;
    }
    // 思考增量单独合批，避免每个 token 都触发一次 React 更新。
    if (event.type === 'thinking') {
      queuedThinking += event.content;
      textTimer ??= setTimeout(flushText, 50);
      return;
    }
    flushText();
    if (event.type === 'progress') {
      if (event.message === lastProgress) return;
      lastProgress = event.message;
    }
    onEvent(event);
    if (event.type === 'error') throw new Error(event.message || 'Coding Agent 执行失败，请稍后重试。');
    if (event.type === 'done' || event.type === 'stopped') completed = true;
  }

  try {
    while (!completed) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1 && !completed) {
        deliver(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
      if (done) {
        if (pending.trim() && !completed) deliver(pending);
        break;
      }
    }
    signal.throwIfAborted();
    if (!completed) throw new Error('连接已结束，但 Coding Agent 尚未返回完成信息，请重试。');
  } finally {
    flushText();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
