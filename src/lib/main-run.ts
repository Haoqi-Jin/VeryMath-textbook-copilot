import { useEffect, useState } from 'react';
import type { SkillRequest } from './types';

// 与 server/main-run-hub.mjs 的 SSE 快照保持一致的最小前端类型。
export type MainRunStatus = 'idle' | 'running' | 'pausing' | 'paused' | 'stopping' | 'completed' | 'stopped' | 'error';

export interface MainRunTool {
  id: string;
  name: string;
  label: string;
  summary: string;
  isError: boolean;
  status: 'running' | 'completed';
  startedAt: number;
  endedAt: number | null;
}

export interface MainRunStep {
  index: number;
  status: 'running' | 'completed';
  startedAt: number;
  endedAt: number | null;
  tools: MainRunTool[];
}

export interface MainRunQueueItem {
  id: string;
  source: 'user' | 'btw';
  prompt: string;
  createdAt: number;
  updatedAt: number;
  contextSummary: string;
  skillId: string;
  promptLength: number;
  edited: boolean;
}

export interface ClaimedMainQueueItem extends MainRunQueueItem {
  request: SkillRequest;
}

export type MainRunControlAction = 'pause' | 'resume' | 'stop' | 'stop-all' | 'continue-queue';

export interface MainRunActivity {
  id: string;
  actor: 'user' | 'btw' | 'main';
  action: string;
  text: string;
  at: number;
}

export interface MainRunInfo {
  id: string;
  skillId: string;
  promptPreview: string;
  status: MainRunStatus;
  startedAt: number;
  endedAt: number | null;
  stepCount: number;
  toolCount: number;
  currentTool: { name: string; label: string; summary: string; startedAt: number } | null;
  currentStepIndex: number | null;
  progress: string;
  reply: string;
  error: string;
  contextSummary: string;
  steps: MainRunStep[];
  artifacts: { id: string; title: string; kind: string; url: string }[];
}

export interface MainRunSnapshot {
  version: number;
  courseId: string;
  conversationId: string;
  status: MainRunStatus;
  run: MainRunInfo | null;
  queue: MainRunQueueItem[];
  queueHold: boolean;
  dispatchVersion: number;
  activities: MainRunActivity[];
  otherConversationActive: boolean;
  sequence: number;
  updatedAt: number;
  serverTime: number;
}

// 只在需要看见主线的窗口挂载；EventSource 断开时浏览器会按服务端给出的 retry 自动重连。
export function useMainRunHub(courseId: string | undefined, conversationId: string | undefined) {
  const [snapshot, setSnapshot] = useState<MainRunSnapshot | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    setSnapshot(null);
    setConnected(false);
    if (!courseId || !conversationId) return;
    const url = `/api/main-run/stream?courseId=${encodeURIComponent(courseId)}&conversationId=${encodeURIComponent(conversationId)}`;
    const source = new EventSource(url);
    source.onopen = () => setConnected(true);
    source.onmessage = (event) => {
      try {
        const next = JSON.parse(event.data) as MainRunSnapshot;
        if (next && next.version === 1) {
          setSnapshot(next);
          setConnected(true);
        }
      } catch { /* 忽略不完整的重连帧 */ }
    };
    source.onerror = () => setConnected(false);
    return () => source.close();
  }, [courseId, conversationId]);

  return { snapshot, connected };
}

export function liveLabel(status: MainRunStatus): string {
  switch (status) {
    case 'running': return '运行中';
    case 'pausing': return '将在下一步开始前暂停';
    case 'paused': return '已暂停';
    case 'stopping': return '正在停止';
    case 'completed': return '上一轮已完成';
    case 'stopped': return '已停止';
    case 'error': return '上一轮出错';
    default: return '空闲';
  }
}

export function elapsedLabel(startedAt: number, endedAt: number | null | undefined, now: number): string {
  const seconds = Math.max(0, Math.floor(((endedAt || now) - startedAt) / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export class MainRunApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'MainRunApiError';
    this.status = status;
  }
}

async function mainRunRequest<T>(path: string, init?: RequestInit, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { ...init, signal });
  if (!response.ok) {
    let message = `请求失败（${response.status}），请稍后重试。`;
    try {
      const body = await response.json() as { error?: string };
      if (body?.error) message = body.error;
    } catch { /* 保留通用错误 */ }
    throw new MainRunApiError(message, response.status);
  }
  return response.json() as Promise<T>;
}

function postMainRun<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return mainRunRequest<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, signal);
}

export function controlMainRun(courseId: string, conversationId: string, action: MainRunControlAction, actor: 'user' | 'btw' = 'user', signal?: AbortSignal): Promise<MainRunSnapshot> {
  return postMainRun<MainRunSnapshot>('/api/main-run/control', { courseId, conversationId, action, actor }, signal);
}

export function addMainQueueItem(courseId: string, conversationId: string, request: SkillRequest, signal?: AbortSignal): Promise<MainRunSnapshot> {
  return postMainRun<MainRunSnapshot>('/api/main-run/queue/add', {
    courseId, conversationId, item: { prompt: request.prompt, request },
  }, signal);
}

export function editMainQueueItem(courseId: string, conversationId: string, id: string, prompt: string): Promise<MainRunSnapshot> {
  return postMainRun<MainRunSnapshot>('/api/main-run/queue/edit', { courseId, conversationId, id, prompt });
}

export function removeMainQueueItem(courseId: string, conversationId: string, id: string): Promise<MainRunSnapshot> {
  return postMainRun<MainRunSnapshot>('/api/main-run/queue/remove', { courseId, conversationId, id });
}

export function moveMainQueueItem(courseId: string, conversationId: string, id: string, toIndex: number): Promise<MainRunSnapshot> {
  return postMainRun<MainRunSnapshot>('/api/main-run/queue/move', { courseId, conversationId, id, toIndex });
}

export function claimNextMainQueueItem(courseId: string, conversationId: string, signal?: AbortSignal): Promise<{ item: ClaimedMainQueueItem | null }> {
  return postMainRun<{ item: ClaimedMainQueueItem | null }>('/api/main-run/queue/claim', { courseId, conversationId }, signal);
}

export function getMainQueuePrompt(courseId: string, conversationId: string, id: string, signal?: AbortSignal): Promise<{ id: string; prompt: string }> {
  const query = new URLSearchParams({ courseId, conversationId, id });
  return mainRunRequest<{ id: string; prompt: string }>(`/api/main-run/queue/item?${query}`, { method: 'GET' }, signal);
}
