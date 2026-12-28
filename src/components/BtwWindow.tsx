import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { AlertCircle, ArrowUp, Brain, Check, ChevronDown, ChevronRight, FileText, LoaderCircle, Pause, Play, Plus, Quote, Sparkles, Square, X } from 'lucide-react';
import type { CourseReference, Message, PromptImage, Scope, SkillRequest } from '../lib/types';
import { runSkill } from '../lib/skill-client';
import { listReferences } from '../lib/storage';
import { takeBtwSeed, type BtwSeed } from '../lib/btw-session';
import { promptImageUrl } from '../lib/image-attachments';
import { useMainRunHub, liveLabel, elapsedLabel, controlMainRun, type MainRunControlAction } from '../lib/main-run';
import Markdown from './Markdown';
import '../btw-window.css';

type BranchMessage = Message & { images?: PromptImage[] };
type BtwAction = { id: string; action: string; label: string; status: 'done' | 'error'; summary: string; at: number };

const scopeLabels: Record<Scope, string> = {
  page: '当前页', section: '当前节', chapter: '当前章', selection: '选中文字',
  range: '指定页码', book: '整本教材', none: '无范围',
};

function elapsedText(seconds: number) {
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function BranchProgress({ message }: { message: BranchMessage }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const seconds = Math.max(0, Math.floor((now - (message.startedAt || now)) / 1000));
  return <div className="task-progress">
    <div className="message-progress"><LoaderCircle size={14} className="spin" /><span title={message.progress}>{message.progress || '正在回答…'}</span></div>
    <small>已用时 {elapsedText(seconds)}</small>
  </div>;
}

function pageLabel(seed: BtwSeed) {
  if (seed.scope === 'range' && seed.pageRange) return `PDF 第 ${seed.pageRange.start}${seed.pageRange.end === seed.pageRange.start ? '' : '–' + seed.pageRange.end} 页`;
  if (seed.scope === 'selection' && seed.selectionPages) return `PDF 第 ${seed.selectionPages.start}${seed.selectionPages.end === seed.selectionPages.start ? '' : '–' + seed.selectionPages.end} 页`;
  if (seed.scope === 'none' || seed.scope === 'book') return '';
  return `PDF 第 ${seed.page} 页`;
}

export default function BtwWindow({ branchId }: { branchId: string }) {
  const [seed] = useState<BtwSeed | null>(() => takeBtwSeed(branchId));
  const [messages, setMessages] = useState<BranchMessage[]>([]);
  const [actions, setActions] = useState<BtwAction[]>([]);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  // 旁支的资料选择是独立副本：可以在这里增减，只影响旁支后续请求，主窗口不变。
  const [referenceIds, setReferenceIds] = useState<string[]>(() => seed?.referenceIds ?? []);
  const [referenceItems, setReferenceItems] = useState<CourseReference[]>([]);
  const [referenceMenuOpen, setReferenceMenuOpen] = useState(false);
  const [referenceLoading, setReferenceLoading] = useState(true);
  const [referenceLoaded, setReferenceLoaded] = useState(false);
  const [referenceError, setReferenceError] = useState('');
  const [referenceRefresh, setReferenceRefresh] = useState(0);
  const referenceMenuRef = useRef<HTMLDivElement>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [controlBusy, setControlBusy] = useState(false);
  const [controlError, setControlError] = useState('');
  const { snapshot: mainRun, connected: mainRunConnected } = useMainRunHub(seed?.book.id, seed?.conversationId);
  const busyRef = useRef(false);
  const messagesRef = useRef<BranchMessage[]>([]);
  const controllerRef = useRef<AbortController | null>(null);
  const startedRef = useRef(false);
  const scrollRef = useRef<HTMLElement>(null);
  const stickRef = useRef(true);

  useEffect(() => { messagesRef.current = messages; }, [messages]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!seed) return;
    document.title = 'VeryMath · 旁支对话';
    if (seed.theme) document.documentElement.dataset.theme = seed.theme;
  }, [seed]);

  // 读取课程完整资料列表，供旁支独立添加/移除；主窗口自己的选择不受影响。
  useEffect(() => {
    if (!seed) return;
    const controller = new AbortController();
    setReferenceLoading(true);
    setReferenceError('');
    listReferences(seed.book.id, controller.signal).then(items => {
      setReferenceItems(items);
      setReferenceLoaded(true);
      setReferenceIds(current => current.filter(id => items.some(item => item.id === id)));
    }).catch(error => {
      if (!controller.signal.aborted) setReferenceError(error instanceof Error ? error.message : '读取课程资料失败。');
    }).finally(() => { if (!controller.signal.aborted) setReferenceLoading(false); });
    return () => controller.abort();
  }, [seed, referenceRefresh]);

  useEffect(() => {
    if (!referenceMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (referenceMenuRef.current?.contains(event.target as Node)) return;
      setReferenceMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setReferenceMenuOpen(false); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown); };
  }, [referenceMenuOpen]);

  // 关闭小窗时停止仍在生成的回答。
  useEffect(() => () => { controllerRef.current?.abort(); }, []);

  useEffect(() => {
    if (!seed || startedRef.current) return;
    startedRef.current = true;
    // 不带问题的 /btw 只打开控制台，首条消息留给输入框。
    if (seed.prompt.trim()) send(seed.prompt, seed.images);
    // 首个问题只在窗口建立时自动发送一次；之后的追问由输入框触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed]);

  useEffect(() => {
    if (!stickRef.current) return;
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages]);

  function onScroll() {
    const element = scrollRef.current;
    if (element) stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
  }

  function patchAssistant(id: string, update: (message: BranchMessage) => BranchMessage) {
    setMessages(current => current.map(message => message.id === id ? update(message) : message));
  }

  function send(question: string, images: PromptImage[] = []) {
    if (!seed || busyRef.current || !question.trim()) return;
    const history = [
      ...seed.history,
      ...messagesRef.current
        .filter(message => message.status !== 'error' && message.status !== 'stopped')
        .map(({ role, content }) => ({ role, content })),
    ];
    const userId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    setMessages(current => [
      ...current,
      { id: userId, role: 'user', content: question, ...(images.length ? { images } : {}) },
      { id: assistantId, role: 'assistant', content: '', status: 'running', startedAt: Date.now(), progress: '旁支对话已发送…' },
    ]);
    stickRef.current = true;
    const abort = new AbortController();
    controllerRef.current = abort;
    busyRef.current = true;
    setBusy(true);
    const request: SkillRequest = {
      skillId: seed.skillId,
      conversationId: seed.conversationId,
      referenceIds,
      ...(seed.skillId === 'slides' && seed.templateId ? { templateId: seed.templateId } : {}),
      book: { id: seed.book.id, title: seed.book.title, filename: seed.book.filename, totalPages: seed.book.totalPages, local: seed.book.local },
      chapter: seed.chapter, page: seed.page, scope: seed.scope,
      ...(seed.scope === 'range' && seed.pageRange ? { pageRange: seed.pageRange } : {}),
      ...(seed.skillId === 'knowledge-graph' ? { knowledgeGraphDetail: seed.knowledgeGraphDetail || 'overview' } : {}),
      selectedText: seed.selectedText, pageText: seed.pageText, prompt: question, artifact: seed.artifact, thinkingLevel: seed.thinkingLevel,
      ...(seed.images.length ? { images: seed.images.map(({ mimeType, data }) => ({ mimeType, data })) } : {}),
      branch: true,
      history,
    };
    void runSkill(request, event => {
      if (abort.signal.aborted || controllerRef.current !== abort) return;
      if (event.type === 'progress') patchAssistant(assistantId, message => ({ ...message, progress: event.message }));
      else if (event.type === 'text') patchAssistant(assistantId, message => ({ ...message, content: message.content + event.content, progress: undefined }));
      else if (event.type === 'thinking') patchAssistant(assistantId, message => ({ ...message, thinking: (message.thinking || '') + event.content }));
      else if (event.type === 'artifact') patchAssistant(assistantId, message => ({
        ...message,
        content: message.content + `${message.content ? '\n\n' : ''}> 旁支对话不保存学习资料「${event.artifact.title}」。如需保存，请在主窗口对应工具中重新生成。`,
      }));
      else if (event.type === 'action') {
        setActions(current => [...current, { id: crypto.randomUUID(), action: event.action, label: event.label, status: event.status, summary: event.summary, at: Date.now() }].slice(-8));
        patchAssistant(assistantId, message => ({ ...message, progress: '动作已执行，正在整理回答…' }));
      }
      else if (event.type === 'done') patchAssistant(assistantId, message => ({ ...message, status: 'done', progress: undefined }));
      else if (event.type === 'stopped') patchAssistant(assistantId, message => ({ ...message, status: 'stopped', progress: event.message || '已停止。' }));
      else if (event.type === 'error') patchAssistant(assistantId, message => ({ ...message, status: 'error', progress: event.message }));
    }, abort.signal).catch(error => {
      if (!abort.signal.aborted && controllerRef.current === abort) {
        patchAssistant(assistantId, message => ({ ...message, status: 'error', progress: error instanceof Error ? error.message : '旁支对话暂时无法连接。' }));
      }
    }).finally(() => {
      if (controllerRef.current === abort) { controllerRef.current = null; busyRef.current = false; setBusy(false); }
    });
  }

  function stop() {
    const abort = controllerRef.current;
    if (!abort) return;
    abort.abort();
    controllerRef.current = null;
    busyRef.current = false;
    setBusy(false);
    setMessages(current => current.map(message => message.status === 'running'
      ? { ...message, status: 'stopped', progress: '已停止。' } : message));
  }

  function submit(event?: FormEvent) {
    event?.preventDefault();
    const question = input.trim();
    if (!question || busyRef.current) return;
    setInput('');
    send(question);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!busyRef.current) submit();
    }
  }

  function toggleReference(id: string, checked: boolean) {
    setReferenceIds(current => {
      if (checked) return current.includes(id) || current.length >= 50 ? current : [...current, id];
      return current.filter(item => item !== id);
    });
  }

  async function controlMain(action: MainRunControlAction) {
    if (!seed?.conversationId || controlBusy) return;
    setControlBusy(true);
    setControlError('');
    try {
      await controlMainRun(seed.book.id, seed.conversationId, action, 'btw');
    } catch (error) {
      setControlError(error instanceof Error ? error.message : '控制主线失败，请稍后重试。');
    } finally {
      setControlBusy(false);
    }
  }

  if (!seed) {
    return <div className="btw-window btw-window-invalid">
      <AlertCircle size={28} />
      <h1>旁支对话的上下文已失效</h1>
      <p>请回到主窗口重新输入 /btw。</p>
      <button type="button" onClick={() => window.close()}>关闭窗口</button>
    </div>;
  }

  const sourcePage = pageLabel(seed);
  // 资料接口尚未返回或失败时，至少还能用启动快照里的已选项做移除；接口成功后才开放“添加”。
  const referenceOptions = referenceLoaded ? referenceItems : (referenceItems.length ? referenceItems : seed.references);
  const referenceTitles = referenceOptions.filter(item => referenceIds.includes(item.id)).map(item => item.title).join('、');
  const hasReferenceControls = referenceOptions.length > 0 || referenceIds.length > 0;
  const canAddReferences = referenceLoaded && referenceItems.some(item => !referenceIds.includes(item.id));
  const liveActive = Boolean(mainRun?.run && ['running', 'pausing', 'paused', 'stopping'].includes(mainRun.run.status));
  const liveElapsed = mainRun?.run && mainRun.status !== 'paused' ? elapsedLabel(mainRun.run.startedAt, mainRun.run.endedAt, now) : '';
  const liveSummary = !seed.conversationId ? '未绑定主线对话'
    : !mainRun ? '正在连接主线…'
      : mainRun.otherConversationActive && !liveActive ? '主线正在另一个对话中运行'
        : mainRun.status === 'running'
          ? `主线运行中${mainRun.run ? ` · 第 ${mainRun.run.stepCount} 步${mainRun.run.currentTool ? ` · ${mainRun.run.currentTool.label}${mainRun.run.currentTool.summary ? ` · ${mainRun.run.currentTool.summary}` : ''}` : ''}` : ''}`
          : mainRun.status === 'idle' ? '主线空闲'
            : `主线${liveLabel(mainRun.status)}`;

  return <div className="btw-window">
    <section className="btw-window-context" aria-label="已继承的上下文">
      <div className="btw-window-book" title={seed.book.title}>{seed.book.title}</div>
      <div className="btw-window-chips">
        <span className="btw-window-chip">{seed.modeTitle || '自由问答'}</span>
        <span className="btw-window-chip">{scopeLabels[seed.scope]}</span>
        {sourcePage && <span className="btw-window-chip">{sourcePage}</span>}
        {seed.pageText && <span className="btw-window-chip">当前页正文</span>}
        {hasReferenceControls && <div className="btw-reference-control" ref={referenceMenuRef}>
          <button type="button" className="btw-window-chip btw-window-chip-button btw-reference-trigger" aria-expanded={referenceMenuOpen} aria-haspopup="true" title={referenceTitles || '本轮没有辅助资料'} onClick={() => setReferenceMenuOpen(open => !open)}>
            辅助资料 {referenceIds.length} 份<ChevronDown size={11} />
          </button>
          {canAddReferences && <button type="button" className="btw-window-chip btw-window-chip-button" title="添加辅助资料" onClick={() => setReferenceMenuOpen(true)}><Plus size={11} />添加</button>}
          {referenceMenuOpen && <div className="btw-reference-menu" role="dialog" aria-label="选择旁支使用的辅助资料">
            <div className="btw-reference-menu-head">
              <strong>本轮资料</strong>
              <button type="button" className="btw-reference-menu-close" aria-label="关闭资料选择" onClick={() => setReferenceMenuOpen(false)}><X size={14} /></button>
            </div>
            <p className="btw-reference-note">只影响旁支之后的提问；主窗口的资料选择不变。</p>
            {referenceError && <div className="btw-reference-error" role="alert"><AlertCircle size={14} /><span>{referenceError}</span><button type="button" onClick={() => setReferenceRefresh(value => value + 1)}>重试</button></div>}
            {referenceOptions.length ? <div className="btw-reference-list">
              {referenceOptions.map(item => {
                const checked = referenceIds.includes(item.id);
                return <label className="btw-reference-option" key={item.id}>
                  <input type="checkbox" checked={checked} disabled={!checked && referenceIds.length >= 50} onChange={event => toggleReference(item.id, event.target.checked)} />
                  <FileText size={13} />
                  <span title={item.title}>{item.title}</span>
                </label>;
              })}
            </div>
              : referenceLoading ? <p className="btw-reference-status"><LoaderCircle size={14} className="spin" />正在读取课程资料…</p>
                : !referenceError && <p className="btw-reference-status">课程里还没有辅助资料。</p>}
            <div className="btw-reference-menu-foot">
              <span>{referenceLoading ? '正在同步…' : `${referenceIds.length} / 50 份`}</span>
              {referenceIds.length > 0 && <button type="button" onClick={() => setReferenceIds([])}>清空</button>}
              <button type="button" className="btw-reference-done" onClick={() => setReferenceMenuOpen(false)}>完成</button>
            </div>
          </div>}
        </div>}
        {seed.artifact && <span className="btw-window-chip" title={seed.artifact.title}>资料：{seed.artifact.title}</span>}
        {seed.images.length > 0 && <span className="btw-window-chip">附图 {seed.images.length} 张</span>}
      </div>
      {seed.selectedText && <details className="btw-window-quote">
        <summary><Quote size={12} />已带入选中的文字 <span>{seed.selectedText.length} 字</span></summary>
        <pre>{seed.selectedText}</pre>
      </details>}
    </section>

    <section className={`btw-live-bar is-${mainRun?.status || 'idle'}${liveOpen ? ' is-open' : ''}`} aria-label="主线实况">
      <button type="button" className="btw-live-toggle" aria-expanded={liveOpen} aria-label="切换主线实况详情" onClick={() => setLiveOpen(open => !open)}>
        <span className={`btw-live-dot is-${mainRun?.status || 'idle'}`} />
        <span className="btw-live-label" title={liveSummary}>{liveSummary}</span>
        {liveElapsed && <span className="btw-live-time">{liveElapsed}</span>}
        {liveOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {mainRun && (liveActive || mainRun.queue.length > 0) && <div className="btw-live-quick">
        {liveActive ? <>
          {mainRun.status === 'running' && <button type="button" disabled={controlBusy} onClick={() => void controlMain('pause')} title="在当前助手步骤结束后暂停，不打断正在输出的内容"><Pause size={13} />暂停</button>}
          {(mainRun.status === 'pausing' || mainRun.status === 'paused') && <button type="button" disabled={controlBusy} onClick={() => void controlMain('resume')} title={mainRun.status === 'paused' ? '从同一个会话继续主线' : '取消已请求的暂停'}>
            <Play size={13} />{mainRun.status === 'paused' ? '继续主线' : '取消暂停'}
          </button>}
          <button type="button" className="is-danger" disabled={controlBusy || mainRun.status === 'stopping'} onClick={() => { if (window.confirm('确定立即停止当前主线吗？\n\n当前这一步会被打断，已经生成的回答会保留；未发送的队列会在停止后自动继续。')) void controlMain('stop'); }} title="立即停止当前主线；未发送的队列会在停止后自动继续">
            <Square size={12} fill="currentColor" />{mainRun.status === 'stopping' ? '正在停止…' : '停止当前'}
          </button>
          {mainRun.queue.length > 0 && !mainRun.queueHold && <button type="button" className="is-danger" disabled={controlBusy} onClick={() => { if (window.confirm('确定停止当前主线，并按住后续待发送队列吗？\n\n当前步骤会被打断；停止后不会自动继续队列，需要时再点“继续队列”。')) void controlMain('stop-all'); }} title="停止当前主线并按住队列，停止后不会自动继续">
            <Square size={12} fill="currentColor" />停止全部
          </button>}
          {mainRun.queue.length > 0 && mainRun.queueHold && <button type="button" disabled={controlBusy} onClick={() => void controlMain('continue-queue')} title="解除队列按住；当前停止步骤结束后自动继续队列"><Play size={13} />继续队列</button>}
        </> : <>
          <span className="btw-live-quick-note">{mainRun.otherConversationActive ? '主线正在另一个对话中运行' : mainRun.queueHold ? '队列已暂停' : `待发送 ${mainRun.queue.length} 条`}</span>
          <button type="button" disabled={controlBusy || mainRun.otherConversationActive} onClick={() => void controlMain('continue-queue')} title={mainRun.otherConversationActive ? '等另一个对话的主线结束后再继续' : '让主窗口开始处理队首消息'}><Play size={13} />继续队列</button>
        </>}
      </div>}
      {controlError && <p className="btw-live-quick-error" role="alert">{controlError}</p>}
      {liveOpen && <div className="btw-live-drawer">
        {!mainRun ? <p className="btw-live-empty">{mainRunConnected ? '正在读取主线实况…' : '正在连接主线实况…'}</p> : <>
          {mainRun.otherConversationActive && <p className="btw-live-warning">主线当前正在另一个对话中运行；这个小窗绑定的是原来的对话。</p>}
          {mainRun.run && <>
            <div className="btw-live-meta">
              <span>操作：{mainRun.run.skillId}</span>
              <span>步骤 {mainRun.run.stepCount}</span>
              <span>工具 {mainRun.run.toolCount}</span>
            </div>
            {mainRun.run.contextSummary && <p className="btw-live-context">{mainRun.run.contextSummary}</p>}
            {mainRun.run.progress && <p className="btw-live-progress" title={mainRun.run.progress}>{mainRun.run.progress}</p>}
            {mainRun.run.error && <p className="btw-live-error" role="alert">{mainRun.run.error}</p>}
            <div className="btw-live-section-title">步骤</div>
            {mainRun.run.steps.length ? <div className="btw-live-steps">
              {mainRun.run.steps.slice(-6).map(step => <div className="btw-live-step" key={step.index}>
                <span className={`btw-live-step-dot is-${step.status}`} />
                <div className="btw-live-step-body">
                  <div className="btw-live-step-head">
                    <strong>第 {step.index} 步</strong>
                    <small>{step.status === 'running' ? '进行中' : elapsedLabel(step.startedAt, step.endedAt, now)}</small>
                  </div>
                  {step.tools.map(tool => <div className={`btw-live-tool${tool.isError ? ' is-error' : ''}`} key={tool.id}>
                    <div className="btw-live-tool-head">
                      <span>{tool.label}</span>
                      {tool.name && tool.name !== tool.label && <code className="btw-live-tool-name">{tool.name}</code>}
                      <small>{tool.isError ? '调用失败' : tool.status === 'running' ? '执行中' : elapsedLabel(tool.startedAt, tool.endedAt, now)}</small>
                    </div>
                    {tool.summary && <p className="btw-live-tool-summary">{tool.summary}</p>}
                  </div>)}
                </div>
              </div>)}
            </div> : <p className="btw-live-empty">还没有可见步骤。</p>}
            {mainRun.run.reply && <details className="btw-live-reply">
              <summary>最新回答 <span>{mainRun.run.reply.length} 字</span></summary>
              <p>{mainRun.run.reply}</p>
            </details>}
          </>}
          {!mainRun.run && <p className="btw-live-empty">主线当前空闲，还没有本进程内的运行记录。</p>}
          {mainRun.queue.length > 0 && <>
            <div className="btw-live-section-title">待发队列 {mainRun.queue.length} 条</div>
            <div className="btw-live-queue">
              {mainRun.queue.map((item, index) => <div className="btw-live-queue-item" key={item.id}>
                <span className={`btw-live-source is-${item.source}`}>{item.source === 'btw' ? '旁支' : '我'}</span>
                <div className="btw-live-queue-main">
                  <span className="btw-live-queue-prompt">{index + 1}. {item.prompt}</span>
                  {item.contextSummary && <small className="btw-live-queue-context">{item.contextSummary}</small>}
                </div>
              </div>)}
            </div>
          </>}
        </>}
      </div>}
    </section>

    {mainRun && mainRun.queue.length > 0 && <button type="button" className="btw-queue-strip" onClick={() => setLiveOpen(true)} title="打开主线实况查看完整队列">
      <span className="btw-queue-strip-count">待发送 {mainRun.queue.length}</span>
      {mainRun.queue[0] && <span className={`btw-live-source is-${mainRun.queue[0].source}`}>{mainRun.queue[0].source === 'btw' ? '旁支' : '我'}</span>}
      {mainRun.queue[0] && <span className="btw-queue-strip-prompt">{mainRun.queue[0].prompt}</span>}
      <span className="btw-queue-strip-more">{mainRun.queue.length > 1 ? `还有 ${mainRun.queue.length - 1} 条` : '查看'}</span>
    </button>}

    <main className="btw-window-messages" ref={scrollRef} onScroll={onScroll}>
      {messages.length === 0 ? <div className="btw-window-loading">{seed.prompt.trim() ? <><LoaderCircle size={16} className="spin" />正在准备旁支对话…</> : '在下方输入问题开始旁支对话；主线实况会在窗口中显示。'}</div> : <div className="messages">
        {messages.map(message => message.role === 'user'
          ? <article key={message.id} className="message message-user">
            {message.content}
            {message.images?.map(image => <img key={image.id} className="btw-window-image" src={promptImageUrl(image)} alt="提问附图" />)}
          </article>
          : <article key={message.id} className="message message-assistant">
            <div className="message-name"><Sparkles size={14} /> 旁支 Copilot</div>
            {message.thinking ? <div className={`message-thinking${expandedThinking[message.id] ? ' is-open' : ''}`}>
              <button type="button" className="message-thinking-toggle" aria-expanded={Boolean(expandedThinking[message.id])} onClick={() => setExpandedThinking(current => ({ ...current, [message.id]: !current[message.id] }))}>
                <ChevronRight size={13} className="message-thinking-arrow" /><Brain size={13} />
                <span>{message.status === 'running' && !message.content ? '正在思考…' : `思考过程（${message.thinking.length} 字）`}</span>
              </button>
              {expandedThinking[message.id] && <div className="message-thinking-body">{message.thinking}</div>}
            </div> : null}
            {message.content && <Markdown book={seed.book}>{message.content}</Markdown>}
            {message.status === 'running' && <BranchProgress message={message} />}
            {(message.status === 'error' || message.status === 'stopped') && <div className="message-error"><AlertCircle size={15} /><span>{message.progress || '暂时无法完成，请稍后重试。'}</span></div>}
            {message.status === 'done' && !message.content && <div className="message-progress"><Check size={14} />已完成</div>}
          </article>)}
      </div>}
      {actions.length > 0 && <div className="btw-action-cards" aria-label="旁支执行的动作">
        {actions.map(action => <article key={action.id} className={`btw-action-card is-${action.status}`}>
          <span className="btw-action-icon">{action.status === 'done' ? <Check size={13} /> : <AlertCircle size={13} />}</span>
          <div className="btw-action-body">
            <strong>{action.label}</strong>
            <p>{action.summary}</p>
          </div>
        </article>)}
      </div>}
    </main>

    <form className="btw-window-composer" onSubmit={submit}>
      <textarea value={input} onChange={event => setInput(event.target.value)} onKeyDown={onKeyDown} onFocus={() => setReferenceMenuOpen(false)}
        placeholder="继续追问…（Enter 发送，Shift+Enter 换行）" aria-label="继续追问" rows={2} />
      {busy
        ? <button type="button" className="btw-window-stop" onClick={stop} title="停止生成" aria-label="停止生成"><Square size={15} /></button>
        : <button type="submit" className="btw-window-send" disabled={!input.trim()} title="发送" aria-label="发送"><ArrowUp size={17} /></button>}
    </form>
  </div>;
}
