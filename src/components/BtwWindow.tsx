import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { AlertCircle, ArrowUp, Brain, Check, ChevronRight, CornerDownLeft, LoaderCircle, Quote, Sparkles, Square, X } from 'lucide-react';
import type { Message, PromptImage, Scope, SkillRequest } from '../lib/types';
import { runSkill } from '../lib/skill-client';
import { takeBtwSeed, type BtwSeed } from '../lib/btw-session';
import { promptImageUrl } from '../lib/image-attachments';
import Markdown from './Markdown';
import '../btw-window.css';

type BranchMessage = Message & { images?: PromptImage[] };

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
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const messagesRef = useRef<BranchMessage[]>([]);
  const controllerRef = useRef<AbortController | null>(null);
  const startedRef = useRef(false);
  const scrollRef = useRef<HTMLElement>(null);
  const stickRef = useRef(true);

  useEffect(() => { messagesRef.current = messages; }, [messages]);

  useEffect(() => {
    if (!seed) return;
    document.title = 'VeryMath · 旁支对话';
    if (seed.theme) document.documentElement.dataset.theme = seed.theme;
  }, [seed]);

  // 关闭小窗时停止仍在生成的回答。
  useEffect(() => () => { controllerRef.current?.abort(); }, []);

  useEffect(() => {
    if (!seed || startedRef.current) return;
    startedRef.current = true;
    send(seed.prompt, seed.images);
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
      referenceIds: seed.referenceIds,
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
      else if (event.type === 'done') patchAssistant(assistantId, message => ({ ...message, status: 'done', progress: undefined }));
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

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!busyRef.current) submit();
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
  const referenceTitles = seed.references.map(reference => reference.title).join('、');

  return <div className="btw-window">
    <header className="btw-window-header">
      <div className="btw-window-title">
        <CornerDownLeft size={18} />
        <div><strong>旁支对话</strong><small>独立小窗 · 不写入主线</small></div>
      </div>
      <button type="button" className="btw-window-close" aria-label="关闭旁支小窗" title="关闭旁支小窗" onClick={() => window.close()}><X size={17} /></button>
    </header>

    <section className="btw-window-context" aria-label="已继承的上下文">
      <div className="btw-window-book" title={seed.book.title}>{seed.book.title}</div>
      <div className="btw-window-chips">
        <span className="btw-window-chip">{seed.modeTitle || '自由问答'}</span>
        <span className="btw-window-chip">{scopeLabels[seed.scope]}</span>
        {sourcePage && <span className="btw-window-chip">{sourcePage}</span>}
        {seed.pageText && <span className="btw-window-chip">当前页正文</span>}
        {seed.references.length > 0 && <span className="btw-window-chip" title={referenceTitles}>辅助资料 {seed.references.length} 份</span>}
        {seed.artifact && <span className="btw-window-chip" title={seed.artifact.title}>资料：{seed.artifact.title}</span>}
        {seed.images.length > 0 && <span className="btw-window-chip">附图 {seed.images.length} 张</span>}
      </div>
      {seed.selectedText && <details className="btw-window-quote">
        <summary><Quote size={12} />已带入选中的文字 <span>{seed.selectedText.length} 字</span></summary>
        <pre>{seed.selectedText}</pre>
      </details>}
    </section>

    <main className="btw-window-messages" ref={scrollRef} onScroll={onScroll}>
      {messages.length === 0 ? <div className="btw-window-loading"><LoaderCircle size={16} className="spin" />正在准备旁支对话…</div> : <div className="messages">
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
    </main>

    <form className="btw-window-composer" onSubmit={submit}>
      <textarea value={input} onChange={event => setInput(event.target.value)} onKeyDown={onKeyDown}
        placeholder="继续追问…（Enter 发送，Shift+Enter 换行）" aria-label="继续追问" rows={2} />
      {busy
        ? <button type="button" className="btw-window-stop" onClick={stop} title="停止生成" aria-label="停止生成"><Square size={15} /></button>
        : <button type="submit" className="btw-window-send" disabled={!input.trim()} title="发送" aria-label="发送"><ArrowUp size={17} /></button>}
    </form>
  </div>;
}
