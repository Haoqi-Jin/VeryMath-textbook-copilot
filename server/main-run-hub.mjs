// 主线运行实况与待发队列，仅在当前进程内保存。
//
// 主线仍然由主窗口发起 /api/agent/run 并持有 HTTP 流、对话记录与文件写入；
// 这个 Hub 只负责：
//   - 给旁支提供主线的实时快照（步骤、工具、最近回答、队列）；
//   - 让旁支/主窗口请求暂停、继续和停止当前主线；
//   - 保存下一次由主窗口认领的待发消息。
// 刷新或退出后队列不保留，这是 V1 的明确边界。
import { randomUUID } from 'node:crypto';

const MAX_STEPS = 12;
const MAX_QUEUE_ITEMS = 20;
const MAX_QUEUE_PROMPT = 20000;
const MAX_ACTIVITIES = 20;
const MAX_REPLY = 6000;
const MAX_HISTORY = 8;
const MAX_JOURNAL_RUNS = 2;
const MAX_JOURNAL_RESULT = 360;

const RUN_STATUS_LABELS = {
  running: '运行中', completed: '正常完成', stopped: '已停止', error: '出错',
};

const SCOPE_LABELS = {
  page: '当前页', section: '当前节', chapter: '当前章', selection: '选中文字',
  range: '指定页码', book: '整本教材', none: '无范围',
};

const TOOL_LABELS = {
  web_search: '联网搜索', fetch_page: '读取网页', github_repo: '查询 GitHub',
  read_textbook_pages: '读取教材', read_pdf_pages: '读取 PDF 原页', search_textbook_pages: '检索教材',
  list_artifacts: '查看学习资料', list_outputs: '查看产物', read_file: '读取文件',
  write_file: '写入文件', read: '读取文件', write: '写入文件', edit: '编辑文件',
  rename_artifact: '重命名资料', delete_artifact: '删除资料', render_lecture_video: '渲染讲解视频',
  obsidian_note: '读写 Obsidian', powershell: '执行命令', bash: '执行命令',
};

function hubError(status, message) {
  return Object.assign(new Error(message), { status });
}

function clip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function tailClip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `…${text.slice(-max)}` : text;
}

export function scopeLabel(scope) {
  return SCOPE_LABELS[scope] || scope || '未指定';
}

export function toolLabel(name) {
  return TOOL_LABELS[name] || name || '工具';
}

// 旁支只能看到主线“正在调用什么”，不转发完整工具输出。参数摘要也会在这里
// 去掉常见的密钥/令牌写法，避免把命令行里的凭证带到另一扇窗口。
const SUMMARY_FIELDS = {
  search_textbook_pages: ['query', 'top_k'],
  read_reference: ['id', 'query', 'page'],
  read_file: ['path'], read: ['path'], write_file: ['path'], write: ['path'], edit: ['path'],
  list_outputs: ['subdir'], list_artifacts: ['kind', 'query'],
  web_search: ['query'], fetch_page: ['url'], github_repo: ['repo'],
  rename_artifact: ['id', 'title'], delete_artifact: ['id'],
  powershell: ['command'], bash: ['command'],
  render_lecture_video: ['title'],
};

function redactToolText(value) {
  return String(value ?? '')
    .replace(/\b(api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|token|secret|password|passwd|authorization|cookie|credential)\b\s*[:=]\s*(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1=[已隐藏]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [已隐藏]')
    .replace(/\b(api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|token|secret|password|passwd|authorization|cookie|credential)\b\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, '$1=[已隐藏]')
    .replace(/(--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|authorization|cookie))(?:\s+|=)("[^"]*"|'[^']*'|\S+)/gi, '$1 [已隐藏]');
}

function flatArg(value, max) {
  const text = redactToolText(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function summarizePages(name, args) {
  const start = Number(args.start) || 1;
  const end = Number(args.end) || start;
  const pages = start === end ? `第 ${start} 页` : `第 ${start}–${end} 页`;
  const images = args.images || (name === 'read_pdf_pages' ? 'pages' : 'none');
  const mode = images === 'none' ? '仅文字'
    : images === 'all' || images === 'pages' ? '附原页图片' : '';
  const path = typeof args.path === 'string' && args.path.trim() ? flatArg(args.path, 100) : '';
  return clip([pages, mode, path].filter(Boolean).join(' · '), 260);
}

export function summarizeToolArgs(toolName, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  if (toolName === 'read_pdf_pages' || toolName === 'read_textbook_pages') return summarizePages(toolName, args);
  const preferred = SUMMARY_FIELDS[toolName];
  const keys = preferred || Object.keys(args).filter((key) => !/^(content|text|html|data|image|images|base64)$/i.test(key)).slice(0, 8);
  const parts = [];
  for (const key of keys) {
    if (!(key in args)) continue;
    let value = args[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (!value.length) continue;
      value = value.slice(0, 4).map((item) => typeof item === 'object' ? '[对象]' : flatArg(item, 50)).join('、') + (value.length > 4 ? '…' : '');
    } else if (typeof value === 'object') {
      value = flatArg(JSON.stringify(value), 100);
    } else if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      continue;
    }
    const text = flatArg(value, key === 'command' ? 240 : 120);
    if (text) parts.push(`${key}: ${text}`);
  }
  return clip(parts.join(' · '), 260);
}

function resultText(value, depth = 0) {
  if (depth > 3 || value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => resultText(item, depth + 1)).filter(Boolean).join(' ');
  if (typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (typeof value.output === 'string') return value.output;
  if (typeof value.message === 'string') return value.message;
  if (Array.isArray(value.content)) {
    return value.content.map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') return item.text;
      return '';
    }).filter(Boolean).join(' ');
  }
  return '';
}

// 主线跨轮承接用的工具结果摘录：只保留很短的一段，脱敏后最多 360 字。
// 它不进入旁支快照，旁支仍只能看到工具名、参数摘要和是否失败。
export function summarizeToolResult(result) {
  const text = redactToolText(clip(resultText(result), 4000)).replace(/\s+/g, ' ').trim();
  return clip(text, MAX_JOURNAL_RESULT);
}

export function describeContext(request) {
  if (!request) return '';
  const parts = [`操作：${request.skillId || 'chat'}`];
  const range = request.scope === 'range' && request.pageRange
    ? `PDF 第 ${request.pageRange.start}–${request.pageRange.end} 页` : '';
  if (request.scope === 'none') parts.push('范围：无范围');
  else parts.push(`范围：${scopeLabel(request.scope)}${range ? `（${range}）` : request.page ? `（PDF 第 ${request.page} 页）` : ''}`);
  if (request.referenceIds?.length) {
    const titles = Array.isArray(request.referenceTitles)
      ? request.referenceTitles.map((entry) => entry?.title).filter((title) => typeof title === 'string' && title.trim())
      : [];
    const titleHint = titles.length
      ? `（${clip(titles.slice(0, 3).join('、'), 60)}${titles.length > 3 ? '…' : ''}）` : '';
    parts.push(`辅助资料 ${request.referenceIds.length} 份${titleHint}`);
  }
  if (request.selectedText) parts.push(`选文“${clip(request.selectedText, 40)}”（${request.selectedText.length} 字）`);
  if (request.pageText) parts.push('当前页正文');
  if (request.templateId) parts.push('指定课件模板');
  if (request.artifact?.title) parts.push(`当前资料《${clip(request.artifact.title, 40)}》`);
  if (request.images?.length) parts.push(`附图 ${request.images.length} 张`);
  return parts.join('；');
}

function queueContextSummary(request) {
  return describeContext(request);
}

// 下一轮主线会带上的内部交接记录。这里只使用工具调用、参数摘要和截断结果，
// 不读取模型隐藏思考；它只存在进程内，且不会通过 snapshot 发给旁支界面。
function formatRunJournal(run) {
  const tools = run.steps.flatMap((step) => step.tools);
  if (!tools.length && run.status === 'completed' && String(run.reply || '').trim()) return '';
  const lines = [`操作：${run.skillId}；本轮要求：“${clip(String(run.prompt || '').replace(/\s+/g, ' ').trim(), 200)}”；结果：${RUN_STATUS_LABELS[run.status] || run.status}`];
  for (const tool of tools.slice(-24)) {
    const parts = [`${tool.label}（${tool.name}）`];
    if (tool.summary) parts.push(tool.summary);
    if (tool.isError) parts.push('调用失败');
    if (tool.resultPreview) parts.push(`结果：${tool.resultPreview}`);
    lines.push(`- ${parts.join('；')}`);
  }
  if (!String(run.reply || '').trim()) {
    lines.push('- 本轮没有留下可见回答；不要仅凭“正常完成”就认为目标已完成，请核对最新的主线对话、工具记录和资料。');
  }
  if (run.error) lines.push(`- 运行错误：${redactToolText(clip(run.error, 300))}`);
  if (run.status !== 'completed' && String(run.reply || '').trim()) {
    lines.push(`- 已显示的部分回答：${clip(run.reply, 500)}`);
  }
  const text = lines.join('\n');
  return text.length > 2400 ? `${text.slice(0, 2400)}…` : text;
}

function cleanHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((item) => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')
    .slice(-MAX_HISTORY)
    .map((item) => ({ role: item.role, content: clip(item.content, 1600) }));
}

function publicActivity(item) {
  return { id: item.id, actor: item.actor, action: item.action, text: item.text, at: item.at };
}

function publicStep(step) {
  return {
    index: step.index,
    status: step.status,
    startedAt: step.startedAt,
    endedAt: step.endedAt || null,
    tools: step.tools.map((tool) => ({
      id: tool.id, name: tool.name, label: tool.label, status: tool.status,
      summary: tool.summary || '', isError: Boolean(tool.isError),
      startedAt: tool.startedAt, endedAt: tool.endedAt || null,
    })),
  };
}

function publicQueueItem(item) {
  return {
    id: item.id, source: item.source, prompt: clip(item.prompt, 600),
    createdAt: item.createdAt, updatedAt: item.updatedAt || item.createdAt,
    contextSummary: item.contextSummary || queueContextSummary(item.request),
    skillId: item.request?.skillId || 'chat',
    promptLength: item.prompt.length,
    edited: Boolean(item.edited),
  };
}

function publicRun(run) {
  if (!run) return null;
  return {
    id: run.id,
    skillId: run.skillId,
    promptPreview: run.promptPreview,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt || null,
    stepCount: run.stepCount,
    toolCount: run.toolCount,
    currentTool: run.currentTool ? { name: run.currentTool.name, label: run.currentTool.label, summary: run.currentTool.summary || '', startedAt: run.currentTool.startedAt } : null,
    currentStepIndex: run.currentStep?.index || null,
    progress: run.progress || '',
    reply: clip(run.reply, 1200),
    error: run.error || '',
    contextSummary: run.contextSummary || '',
    steps: run.steps.map(publicStep),
    artifacts: run.artifacts.slice(-6),
  };
}

export class MainRunHub {
  constructor() {
    this.states = new Map();
    this.active = new Map();
  }

  keyFor(courseId, conversationId) {
    if (typeof courseId !== 'string' || !courseId.trim() || typeof conversationId !== 'string' || !conversationId.trim()) {
      throw hubError(400, '缺少教材或对话标识。');
    }
    return `${courseId}::${conversationId}`;
  }

  stateFor(courseId, conversationId) {
    const key = this.keyFor(courseId, conversationId);
    let state = this.states.get(key);
    if (!state) {
      state = {
        key, courseId, conversationId,
        run: null, queue: [], activities: [], sequence: 0,
        queueHold: false, dispatchVersion: 0, journal: [],
        subscribers: new Set(), replyTimer: null, updatedAt: Date.now(),
      };
      this.states.set(key, state);
    }
    return state;
  }

  touch(state, { immediate = false } = {}) {
    state.sequence += 1;
    state.updatedAt = Date.now();
    if (!state.subscribers.size) return;
    if (!immediate && state.replyTimer) return;
    const send = () => {
      state.replyTimer = null;
      let snapshot;
      try { snapshot = this.snapshot(state.courseId, state.conversationId); }
      catch { return; }
      for (const listener of [...state.subscribers]) {
        try { listener(snapshot); } catch { /* 单个连接断开不应影响其他订阅者 */ }
      }
    };
    if (immediate) {
      if (state.replyTimer) clearTimeout(state.replyTimer);
      state.replyTimer = null;
      send();
    } else {
      state.replyTimer = setTimeout(send, 250);
      state.replyTimer.unref?.();
    }
  }

  subscribe(courseId, conversationId, listener) {
    const state = this.stateFor(courseId, conversationId);
    state.subscribers.add(listener);
    return () => {
      state.subscribers.delete(listener);
      if (!state.subscribers.size && state.replyTimer) {
        clearTimeout(state.replyTimer);
        state.replyTimer = null;
      }
    };
  }

  recordActivity(state, { actor, action, text }) {
    state.activities.push({
      id: randomUUID(), actor: actor === 'btw' ? 'btw' : actor === 'main' ? 'main' : 'user',
      action, text, at: Date.now(),
    });
    if (state.activities.length > MAX_ACTIVITIES) state.activities.splice(0, state.activities.length - MAX_ACTIVITIES);
  }

  snapshot(courseId, conversationId) {
    const state = this.stateFor(courseId, conversationId);
    const run = state.run;
    const activeElsewhere = [...this.active.values()].some((entry) => entry.key !== state.key);
    return {
      version: 1,
      courseId: state.courseId,
      conversationId: state.conversationId,
      status: run?.status || 'idle',
      run: publicRun(run),
      queue: state.queue.map(publicQueueItem),
      queueHold: Boolean(state.queueHold),
      dispatchVersion: state.dispatchVersion,
      activities: state.activities.slice(-8).map(publicActivity),
      otherConversationActive: activeElsewhere,
      sequence: state.sequence,
      updatedAt: state.updatedAt,
      serverTime: Date.now(),
    };
  }

  // 给旁支模型更完整的只读快照（含主线最近对话与队列上下文），不通过 SSE 发送。
  agentSnapshot(courseId, conversationId) {
    const state = this.stateFor(courseId, conversationId);
    const run = state.run;
    const activeElsewhere = [...this.active.values()].some((entry) => entry.key !== state.key);
    return {
      status: run?.status || 'idle',
      active: Boolean(run && ['running', 'pausing', 'paused', 'stopping'].includes(run.status)),
      otherConversationActive: activeElsewhere,
      run: run ? {
        id: run.id,
        skillId: run.skillId,
        status: run.status,
        prompt: run.prompt,
        promptPreview: run.promptPreview,
        contextSummary: run.contextSummary,
        startedAt: run.startedAt,
        endedAt: run.endedAt || null,
        progress: run.progress || '',
        currentTool: run.currentTool ? { name: run.currentTool.name, label: run.currentTool.label, summary: run.currentTool.summary || '' } : null,
        stepCount: run.stepCount,
        toolCount: run.toolCount,
        reply: tailClip(run.reply, 4000),
        error: run.error || '',
        history: run.history || [],
        steps: run.steps.map(publicStep),
        artifacts: run.artifacts.slice(-8),
      } : null,
      queue: state.queue.map((item) => ({
        ...publicQueueItem(item), source: item.source, edited: Boolean(item.edited),
      })),
      queueHold: Boolean(state.queueHold),
      dispatchVersion: state.dispatchVersion,
      activities: state.activities.slice(-8).map(publicActivity),
      updatedAt: state.updatedAt,
    };
  }

  beginRun({ courseId, conversationId, runId = randomUUID(), request, controller }) {
    const state = this.stateFor(courseId, conversationId);
    if (this.active.size > 0) throw hubError(409, 'Agent 正在处理另一个操作。');
    if (state.run && ['running', 'pausing', 'paused', 'stopping'].includes(state.run.status)) {
      throw hubError(409, 'Agent 正在处理另一个操作。');
    }
    const run = {
      id: runId,
      courseId, conversationId,
      skillId: request.skillId,
      prompt: request.prompt,
      promptPreview: clip(request.prompt, 180),
      contextSummary: describeContext(request),
      history: cleanHistory(request.history),
      request,
      controller,
      startedAt: Date.now(),
      endedAt: null,
      status: 'running',
      steps: [], currentStep: null,
      stepCount: 0, toolCount: 0,
      currentTool: null,
      progress: '正在准备课程资料…',
      reply: '',
      error: '',
      artifacts: [],
      pauseRequested: false,
      pauseWaiters: [],
    };
    state.run = run;
    this.active.set(runId, { key: state.key, state, run });
    state.replyTimer = null;
    this.touch(state, { immediate: true });
    return run;
  }

  finishRun(runId, { status = 'completed', error = '' } = {}) {
    const entry = this.active.get(runId);
    if (!entry) return false;
    const { state, run } = entry;
    run.status = ['completed', 'stopped', 'error'].includes(status) ? status : 'completed';
    run.endedAt = Date.now();
    run.error = clip(error, 600);
    run.pauseRequested = false;
    run.currentTool = null;
    for (const done of run.pauseWaiters.splice(0)) done();
    if (state.run?.id === runId && run.steps.length) {
      for (const step of run.steps) if (step.status === 'running') step.status = 'completed', step.endedAt = run.endedAt;
    }
    this.active.delete(runId);
    // 正常完成和用户主动停止都让队列继续；出错时先停住队列，避免失败项被反复重试。
    // 只有显式“停止全部”才会在停止时把队列也按住。
    if (run.status === 'error' && state.queue.length) state.queueHold = true;
    if (['completed', 'stopped'].includes(run.status) && state.queue.length && !state.queueHold) {
      state.dispatchVersion += 1;
    }
    const journal = formatRunJournal(run);
    if (journal) state.journal = [...(state.journal || []), journal].slice(-MAX_JOURNAL_RUNS);
    this.touch(state, { immediate: true });
    return true;
  }

  // 暂停请求先把状态标为 pausing；等 Agent 到下一轮助手边界时由 waitIfPaused 真正停住。
  requestPause(courseId, conversationId, actor = 'user') {
    const state = this.stateFor(courseId, conversationId);
    const run = this.activeRunFor(state);
    if (!run) throw hubError(409, '主线当前没有运行中的任务。');
    if (run.status === 'paused') return { status: 'paused', run };
    if (run.status === 'stopping') throw hubError(409, '主线正在停止。');
    if (!run.pauseRequested) {
      run.pauseRequested = true;
      run.status = 'pausing';
      run.progress = '将在下一步开始前暂停…';
      this.recordActivity(state, {
        actor, action: 'pause',
        text: actor === 'btw' ? '旁支请求暂停主线；当前步骤结束后生效。' : '暂停主线；当前步骤结束后生效。',
      });
      this.touch(state, { immediate: true });
    }
    return { status: 'pausing', run };
  }

  activeRunFor(state) {
    const entry = this.active.get(state.run?.id);
    return entry && entry.state === state ? state.run : null;
  }

  async waitIfPaused(runId, signal) {
    const entry = this.active.get(runId);
    if (!entry) return;
    const { state, run } = entry;
    if (!run.pauseRequested) return;
    if (run.status !== 'paused') {
      run.status = 'paused';
      run.progress = '主线已暂停；等待用户在主线或旁支继续。';
      this.recordActivity(state, { actor: 'main', action: 'paused', text: '主线已在下一步前暂停。' });
      this.touch(state, { immediate: true });
    }
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', done);
        resolve();
      };
      run.pauseWaiters.push(done);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
  }

  resume(courseId, conversationId, actor = 'user') {
    const state = this.stateFor(courseId, conversationId);
    const run = this.activeRunFor(state);
    if (!run) throw hubError(409, '主线当前没有运行中的任务。');
    if (!run.pauseRequested && run.status !== 'paused' && run.status !== 'pausing') {
      throw hubError(409, '主线没有暂停。');
    }
    run.pauseRequested = false;
    run.status = 'running';
    run.progress = '已继续执行…';
    for (const done of run.pauseWaiters.splice(0)) done();
    this.recordActivity(state, {
      actor, action: 'resume', text: actor === 'btw' ? '旁支让主线继续执行。' : '主线继续执行。',
    });
    this.touch(state, { immediate: true });
    return { status: 'running', run };
  }

  stop(courseId, conversationId, actor = 'user') {
    const state = this.stateFor(courseId, conversationId);
    const run = this.activeRunFor(state);
    if (!run) throw hubError(409, '主线当前没有运行中的任务。');
    if (run.status === 'stopping') return { status: 'stopping', run };
    run.pauseRequested = false;
    run.status = 'stopping';
    run.progress = '正在停止主线…';
    for (const done of run.pauseWaiters.splice(0)) done();
    this.recordActivity(state, {
      actor, action: 'stop', text: actor === 'btw' ? '旁支要求立即停止主线；当前步骤不会继续等待。' : '立即停止主线。',
    });
    this.touch(state, { immediate: true });
    run.controller?.abort();
    return { status: 'stopping', run };
  }

  // 停止当前任务并按住后续队列。必须先把 queueHold 置位再 abort，确保 finishRun
  // 不会在停止回调里又把下一条队列消息拉起来。
  stopAll(courseId, conversationId, actor = 'user') {
    const state = this.stateFor(courseId, conversationId);
    const run = this.activeRunFor(state);
    if (!run && !state.queue.length) {
      throw hubError(409, '主线当前没有运行中的任务，也没有待发送队列。');
    }
    state.queueHold = true;
    if (run) this.stop(courseId, conversationId, actor);
    this.recordActivity(state, {
      actor, action: 'stop-all',
      text: `${actor === 'btw' ? '旁支' : '主窗口'}停止当前主线并按住待发送队列。`,
    });
    this.touch(state, { immediate: true });
    return { status: run ? 'stopping' : (state.run?.status || 'idle'), run, queueHold: true };
  }

  // 用户/旁支明确要求继续时，清除暂停并唤醒主窗口认领队首。运行时只解除按住，
  // 当前轮结束/停止后会自然继续；空闲时递增 dispatchVersion 让主窗口重新拉起队列。
  requestContinue(courseId, conversationId, actor = 'user') {
    const state = this.stateFor(courseId, conversationId);
    if (!state.queue.length) throw hubError(409, '待发送队列为空，没有可继续的消息。');
    const active = Boolean(this.activeRunFor(state));
    if (!active && this.active.size > 0) {
      throw hubError(409, '主线正在另一个对话中运行，请等它结束后再继续这段队列。');
    }
    state.queueHold = false;
    if (!active) state.dispatchVersion += 1;
    this.recordActivity(state, {
      actor, action: 'queue.continue',
      text: `${actor === 'btw' ? '旁支' : '主窗口'}要求继续待发送队列。`,
    });
    this.touch(state, { immediate: true });
    return state;
  }

  addQueueItem({ courseId, conversationId, item, actor = 'user' }) {
    const state = this.stateFor(courseId, conversationId);
    if (state.queue.length >= MAX_QUEUE_ITEMS) throw hubError(409, `主线队列最多保留 ${MAX_QUEUE_ITEMS} 条消息。`);
    const prompt = String(item?.prompt || '').trim();
    if (!prompt) throw hubError(400, '待发消息不能为空。');
    if (prompt.length > MAX_QUEUE_PROMPT) throw hubError(400, '待发消息太长，请缩短后再排入。');
    if (!item?.request || typeof item.request !== 'object') throw hubError(400, '待发消息缺少上下文。');
    const request = { ...item.request, prompt };
    const source = actor === 'btw' ? 'btw' : 'user';
    const active = Boolean(this.activeRunFor(state));
    const entry = {
      id: randomUUID(), source, prompt, request,
      createdAt: Date.now(), updatedAt: null, edited: false,
      contextSummary: queueContextSummary(request),
    };
    state.queue.push(entry);
    // 空闲时旁支“发送”直接排入并唤醒主窗口；主线忙碌时等本轮结束/停止。
    if (!active && this.active.size === 0 && !state.queueHold) state.dispatchVersion += 1;
    this.recordActivity(state, {
      actor, action: 'queue.add',
      text: `${actor === 'btw' ? '旁支' : '主窗口'}排入一条消息：“${clip(prompt, 60)}”`,
    });
    this.touch(state, { immediate: true });
    return entry;
  }

  // 只给主线下一轮使用；旁支快照不包含这段内部衔接日志。
  getPreviousRunJournal(courseId, conversationId) {
    const state = this.stateFor(courseId, conversationId);
    return (state.journal || []).slice(-MAX_JOURNAL_RUNS).join('\n\n— 上一轮记录 —\n\n');
  }

  getQueueRequestTemplate(courseId, conversationId, fallbackRequest = null) {
    const state = this.stateFor(courseId, conversationId);
    const run = this.activeRunFor(state);
    const source = run?.request || state.run?.request || fallbackRequest;
    if (!source) throw hubError(409, '主线还没有本轮上下文，无法为旁支排队；请先在主窗口发送一条消息。');
    const { prompt: _prompt, history: _history, images: _images, branch: _branch, watch: _watch, ...rest } = source;
    return { ...rest, conversationId, history: [], images: undefined, prompt: '' };
  }

  getQueueItem(courseId, conversationId, id) {
    const state = this.stateFor(courseId, conversationId);
    const item = state.queue.find((entry) => entry.id === id);
    if (!item) throw hubError(404, '没有找到这条待发消息，它可能已经被发送或删除。');
    return item;
  }

  updateQueueItem({ courseId, conversationId, id, prompt, actor = 'user' }) {
    const state = this.stateFor(courseId, conversationId);
    const item = state.queue.find((entry) => entry.id === id);
    if (!item) throw hubError(404, '没有找到这条待发消息，它可能已经被发送或删除。');
    if (actor === 'btw' && item.source !== 'btw') throw hubError(403, '旁支只能修改自己排入的消息，不能改动用户的队列内容。');
    const nextPrompt = String(prompt || '').trim();
    if (!nextPrompt) throw hubError(400, '待发消息不能为空。');
    if (nextPrompt.length > MAX_QUEUE_PROMPT) throw hubError(400, '待发消息太长，请缩短后再排入。');
    item.prompt = nextPrompt;
    item.request = { ...item.request, prompt: nextPrompt };
    item.updatedAt = Date.now();
    item.edited = true;
    this.recordActivity(state, {
      actor, action: 'queue.edit',
      text: `${actor === 'btw' ? '旁支' : '主窗口'}修改了${item.source === 'btw' ? '旁支' : '用户'}排入的消息：“${clip(nextPrompt, 60)}”`,
    });
    this.touch(state, { immediate: true });
    return item;
  }

  removeQueueItem({ courseId, conversationId, id, actor = 'user' }) {
    const state = this.stateFor(courseId, conversationId);
    const index = state.queue.findIndex((entry) => entry.id === id);
    if (index < 0) throw hubError(404, '没有找到这条待发消息，它可能已经被发送或删除。');
    const item = state.queue[index];
    if (actor === 'btw' && item.source !== 'btw') throw hubError(403, '旁支只能撤回自己排入的消息，不能删除用户排的队列内容。');
    state.queue.splice(index, 1);
    this.recordActivity(state, {
      actor, action: 'queue.remove',
      text: `${actor === 'btw' ? '旁支' : '主窗口'}撤下了${item.source === 'btw' ? '旁支' : '用户'}排入的消息：“${clip(item.prompt, 60)}”`,
    });
    this.touch(state, { immediate: true });
    return item;
  }

  moveQueueItem({ courseId, conversationId, id, toIndex, actor = 'user' }) {
    const state = this.stateFor(courseId, conversationId);
    const fromIndex = state.queue.findIndex((entry) => entry.id === id);
    if (fromIndex < 0) throw hubError(404, '没有找到这条待发消息，它可能已经被发送或删除。');
    let target = Number.isInteger(toIndex) ? toIndex : fromIndex;
    if (target < 0) target = 0;
    if (target >= state.queue.length) target = state.queue.length - 1;
    if (target === fromIndex) return state.queue[fromIndex];
    const [item] = state.queue.splice(fromIndex, 1);
    state.queue.splice(target, 0, item);
    this.recordActivity(state, {
      actor, action: 'queue.move',
      text: `${actor === 'btw' ? '旁支' : '主窗口'}调整了队列顺序：把“${clip(item.prompt, 40)}”移到第 ${target + 1} 位`,
    });
    this.touch(state, { immediate: true });
    return item;
  }

  claimNextQueueItem({ courseId, conversationId }) {
    const state = this.stateFor(courseId, conversationId);
    if (this.activeRunFor(state)) throw hubError(409, '主线仍在运行，不能开始下一条队列消息。');
    const item = state.queue.shift();
    if (!item) return null;
    this.recordActivity(state, {
      actor: 'main', action: 'queue.claim',
      text: `主窗口开始处理${item.source === 'btw' ? '旁支' : '用户'}排入的消息：“${clip(item.prompt, 60)}”`,
    });
    this.touch(state, { immediate: true });
    return item;
  }

  noteProgress(runId, message) {
    const entry = this.active.get(runId);
    if (!entry) return;
    entry.run.progress = clip(message, 300);
    this.touch(entry.state);
  }

  appendReply(runId, delta) {
    const entry = this.active.get(runId);
    if (!entry) return;
    const run = entry.run;
    run.reply = tailClip(run.reply + String(delta || ''), MAX_REPLY);
    run.progress = '';
    this.touch(entry.state);
  }

  addArtifact(runId, artifact) {
    const entry = this.active.get(runId);
    if (!entry) return;
    entry.run.artifacts.push({
      id: artifact.id, title: clip(artifact.title, 80), kind: artifact.kind,
      url: artifact.url || '',
    });
    this.touch(entry.state, { immediate: true });
  }

  noteTurnStart(runId) {
    const entry = this.active.get(runId);
    if (!entry) return;
    const run = entry.run;
    if (run.currentStep && run.currentStep.status === 'running') {
      run.currentStep.status = 'completed';
      run.currentStep.endedAt = Date.now();
    }
    run.currentTool = null;
    const step = {
      index: ++run.stepCount,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      tools: [],
    };
    run.steps.push(step);
    if (run.steps.length > MAX_STEPS) run.steps.splice(0, run.steps.length - MAX_STEPS);
    run.currentStep = step;
    this.touch(entry.state, { immediate: true });
  }

  noteTurnEnd(runId) {
    const entry = this.active.get(runId);
    if (!entry) return;
    const run = entry.run;
    if (run.currentStep) {
      run.currentStep.status = 'completed';
      run.currentStep.endedAt = Date.now();
      run.currentStep = null;
    }
    run.currentTool = null;
    this.touch(entry.state, { immediate: true });
  }

  noteToolStart(runId, { toolCallId, toolName, args }) {
    const entry = this.active.get(runId);
    if (!entry) return;
    const run = entry.run;
    const tool = {
      id: toolCallId || randomUUID(), name: toolName || 'tool',
      label: toolLabel(toolName), summary: summarizeToolArgs(toolName, args), status: 'running',
      isError: false, resultPreview: '', startedAt: Date.now(), endedAt: null,
    };
    run.toolCount += 1;
    run.currentTool = tool;
    if (run.currentStep) run.currentStep.tools.push(tool);
    this.touch(entry.state, { immediate: true });
  }

  noteToolEnd(runId, { toolCallId, isError, result }) {
    const entry = this.active.get(runId);
    if (!entry) return;
    const run = entry.run;
    const resultPreview = summarizeToolResult(result);
    for (const step of run.steps) {
      const tool = step.tools.find((item) => item.id === toolCallId);
      if (tool) {
        tool.status = 'completed';
        tool.isError = Boolean(isError);
        tool.resultPreview = resultPreview;
        tool.endedAt = Date.now();
      }
    }
    if (run.currentTool?.id === toolCallId) run.currentTool = null;
    this.touch(entry.state, { immediate: true });
  }
}

export const mainRunHub = new MainRunHub();
