import { memo, useCallback, useEffect, useRef, useState, type ClipboardEvent, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ArrowDown, ArrowUp, BookOpen, Brain, Check, ChevronDown, ChevronRight, ClipboardList, CornerDownLeft, FileSliders, FileText, Globe, LibraryBig, LoaderCircle, Maximize2, Minimize2, Network, Pause, Play, Plus, Quote, RotateCw, Sparkles, Square, Video, Waypoints, X, ArrowUpRight, History, type LucideIcon } from 'lucide-react';
import type { Artifact, Book, BtwLaunchContext, Chapter, CourseReference, KnowledgeGraphDetail, Message, PageRange, PromptImage, Scope, SkillId, SkillInfo, ThinkingLevel } from '../lib/types';
import type { AgentModel } from '../lib/skill-client';
import type { BtwAnswer } from '../App';
import { createPromptImage, PROMPT_IMAGE_LIMIT, promptImageUrl } from '../lib/image-attachments';
import Markdown from './Markdown';
import './slide-template-picker.css';
import './scope-picker.css';
import ModelThinkingPicker from './ModelThinkingPicker';
import TaskProgress from './TaskProgress';
import MainQueue from './MainQueue';
import type { MainRunQueueItem, MainRunStatus } from '../lib/main-run';
import { useHeaderSlot, useWideHeader } from '../lib/useHeaderSlot';
import { pageRangeError } from '../../shared/page-range.mjs';

interface SlashCommand {
  command: string;
  skillId: SkillId;
  title: string;
  subtitle: string;
  icon: LucideIcon;
  defaultPage: boolean;
}

// 这些是输入框里的斜杠命令。没有匹配项时就是自由问答，不保存“当前工具”状态。
const slashCommands: SlashCommand[] = [
  { command: 'textbook-parse', skillId: 'textbook-parse', title: '教材解析', subtitle: '提取正文公式与图片', icon: FileText, defaultPage: true },
  { command: 'explain', skillId: 'explain', title: '讲解内容', subtitle: '把难点讲明白', icon: BookOpen, defaultPage: true },
  { command: 'quiz', skillId: 'quiz', title: '知识点出题', subtitle: '围绕知识点练一练', icon: ClipboardList, defaultPage: true },
  { command: 'mindmap', skillId: 'mindmap', title: '思维导图', subtitle: '梳理章节脉络', icon: Waypoints, defaultPage: true },
  { command: 'knowledge-graph', skillId: 'knowledge-graph', title: '知识图谱', subtitle: '发现知识间的联系', icon: Network, defaultPage: true },
  { command: 'slides', skillId: 'slides', title: '生成课件', subtitle: '把知识变成课件', icon: FileSliders, defaultPage: true },
  { command: 'video', skillId: 'video', title: '讲解视频', subtitle: '跟着讲解学一遍', icon: Video, defaultPage: true },
  { command: 'topic-pack-author', skillId: 'topic-pack-author', title: '专题包制作', subtitle: '把资料做成讲解包', icon: LibraryBig, defaultPage: false },
  { command: 'web-search', skillId: 'chat', title: '联网查资料', subtitle: '搜索并核对官网文档', icon: Globe, defaultPage: false },
  { command: 'btw', skillId: 'chat', title: '旁支对话', subtitle: '另开小窗旁听主线；不带问题也可打开控制台', icon: CornerDownLeft, defaultPage: false },
];

function commandQueryFromInput(value: string): string | null {
  // 只要 / 后面还没有空格，就保持菜单打开；这样也能用中文标题或用途来筛选命令。
  const match = /^\/(\S*)$/.exec(value);
  return match ? match[1].toLowerCase() : null;
}

function slashCommandMatchRank(item: SlashCommand, query: string): number {
  if (!query) return 0;
  const command = item.command.toLowerCase();
  if (command === query) return 0;
  if (command.startsWith(query)) return 1;
  if (command.includes(query)) return 2;
  const title = item.title.toLowerCase();
  if (title.startsWith(query)) return 3;
  if (title.includes(query)) return 4;
  return item.subtitle.toLowerCase().includes(query) ? 5 : -1;
}

function parseSlashCommand(value: string): { command: SlashCommand; rest: string } | null {
  const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(value.trim());
  if (!match) return null;
  const command = slashCommands.find(item => item.command === match[1].toLowerCase());
  if (!command) return null;
  return { command, rest: (match[2] || '').trim() };
}

// 对话区只依赖消息和当前教材。输入框里的每个字符都会更新 CopilotPanel，
// 把消息列表单独记忆化，避免长对话在打字时跟着重渲染和重新排版。
const ConversationMessages = memo(function ConversationMessages({ messages, book, busy, onArtifact, onRegenerate }: {
  messages: Message[]; book: Book; busy: boolean;
  onArtifact: (artifact: Artifact) => void; onRegenerate: (messageId: string) => void;
}) {
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  return <div className="messages" aria-live="polite">{messages.map(message => <article key={message.id} className={`message message-${message.role}`}>
    {message.role === 'assistant' && <div className="message-name"><Sparkles size={14} /> Copilot</div>}
    {message.role === 'user' && message.source && <div className={`message-source is-${message.source}`}>{message.source === 'btw' ? '旁支排入' : '队列发送'}</div>}
    {message.references?.length ? <div className="message-references">{message.references.map(reference => <a key={reference.id} href={reference.url} target="_blank" rel="noreferrer"><FileText size={12} />{reference.title}</a>)}</div> : null}
    {message.thinking ? <div className={`message-thinking${expandedThinking[message.id] ? ' is-open' : ''}`}>
      <button type="button" className="message-thinking-toggle" aria-expanded={Boolean(expandedThinking[message.id])} onClick={() => setExpandedThinking(current => ({ ...current, [message.id]: !current[message.id] }))}>
        <ChevronRight size={13} className="message-thinking-arrow" />
        <Brain size={13} />
        <span>{message.status === 'running' && !message.content ? '正在思考…' : `思考过程（${message.thinking.length} 字）`}</span>
      </button>
      {expandedThinking[message.id] && <div className="message-thinking-body">{message.thinking}</div>}
    </div> : null}
    {message.content && <Markdown book={book}>{message.content}</Markdown>}
    {message.status === 'running' && <TaskProgress message={message} />}
    {(message.status === 'error' || message.status === 'stopped') && <div className="message-error"><AlertCircle size={15} /><span>{message.progress || '暂时无法完成，请稍后重试。'}</span></div>}
    {message.artifacts?.map(artifact => <button className="artifact-message" key={artifact.id} onClick={() => onArtifact(artifact)}><FileSliders size={18} /><span>{artifact.title}<small>点击在左侧查看</small></span><ArrowUpRight size={16} /></button>)}
    {message.status === 'done' && !message.content && !message.artifacts?.length && <div className="message-progress"><Check size={14} />已完成</div>}
    {message.role === 'assistant' && message.status !== 'running' && !message.artifacts?.length && <div className="message-actions">
      <button type="button" className="message-regenerate" disabled={busy || Boolean(message.request?.imageCount)} title={message.request?.imageCount ? '这条回答用到图片，请重新添加图片后发送' : '按原问题重新生成，替换这条回答'} onClick={() => onRegenerate(message.id)}><RotateCw size={12} />重新生成</button>
    </div>}
  </article>)}</div>;
});

interface Props {
  references: CourseReference[]; referenceQuestionId: number; onRemoveReference: (id: string) => void;
  book: Book; page: number; chapter?: Chapter; selectedText: string; onClearSelection: () => void; onShowTextbook: () => void; onShowReferences: () => void;
  contextArtifact?: Artifact; onClearArtifact: () => void;
  skills: SkillInfo[]; messages: Message[]; busy: boolean; running: boolean; images: PromptImage[]; onAddImage: (image: PromptImage) => void; onRemoveImage: (id: string) => void;
  onSend: (id: SkillId, prompt: string, scope: Scope, knowledgeGraphDetail?: KnowledgeGraphDetail, templateId?: string, pageRange?: PageRange, images?: PromptImage[]) => void;
  onQueue?: (id: SkillId, prompt: string, scope: Scope, knowledgeGraphDetail?: KnowledgeGraphDetail, templateId?: string, pageRange?: PageRange, images?: PromptImage[]) => Promise<boolean>;
  mainQueue?: MainRunQueueItem[]; mainQueueHold?: boolean; mainStatus?: MainRunStatus; mainControlNotice?: string; queueOpsBusy?: boolean;
  onPause?: () => void; onResume?: () => void; onContinueQueue?: () => void; onStopAllQueue?: () => void;
  onLoadQueuePrompt?: (id: string) => Promise<string>;
  onEditQueue?: (id: string, prompt: string) => Promise<boolean>; onRemoveQueue?: (id: string) => void; onMoveQueue?: (id: string, toIndex: number) => void;
  thinkingLevel: ThinkingLevel; onThinkingLevel: (next: ThinkingLevel) => void;
  model: string; models: AgentModel[]; onModelChange: (next: string) => Promise<void>;
  // 旁支对话（/btw）：回答只在内存里，不写主线 messages。
  btw?: BtwAnswer | null; btwBusy?: boolean;
  onBtw?: (prompt: string, context: BtwLaunchContext) => void;
  onCloseBtw?: () => void;
  onStop: () => void; onReset: () => void; onHistory: () => void; onArtifact: (artifact: Artifact) => void; onRegenerate: (messageId: string) => void; onSettings: () => void;
  scale: number; onScale: (next: number) => void;
  copilotFocused: boolean; onToggleCopilotFocus: () => void;
}

// 对话区字号档位：0.85x 最紧凑，1.45x 最大。
const SCALES = [0.85, 1, 1.15, 1.3, 1.45];

export default function CopilotPanel(props: Props) {
  const { book, page, selectedText, contextArtifact, skills, messages, busy } = props;
  const { thinkingLevel, onThinkingLevel: setThinkingLevel } = props;
  const [prompt, setPrompt] = useState('');
  const [scope, setScope] = useState<Scope>('none');
  const [scopeOpen, setScopeOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const onModelMenuOpenChange = useCallback((next: boolean) => {
    setModelMenuOpen(next);
    if (next) setScopeOpen(false);
  }, []);
  const [rangeStart, setRangeStart] = useState(String(page));
  const [rangeEnd, setRangeEnd] = useState(String(page));
  const [templateId, setTemplateId] = useState('');
  const [knowledgeGraphDetail, setKnowledgeGraphDetail] = useState<KnowledgeGraphDetail>('overview');
  const [imageError, setImageError] = useState('');
  // 斜杠命令菜单只跟随输入框里的命令前缀；选中后会写入 /命令 文本，不设置持久的工具状态。
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const [referencesOpen, setReferencesOpen] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  // 排队请求返回前不重复提交，避免按两次 Enter 把同一句话排两遍。
  const queueing = useRef(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const skillMenu = useRef<HTMLDivElement>(null);
  const referenceMenu = useRef<HTMLDivElement>(null);
  // 宽屏时头部并进顶栏，与教材工具栏同排；窄屏回退到面板内。
  const headerSlot = useHeaderSlot('header-copilot-slot');
  const compactHeader = useWideHeader() && Boolean(headerSlot);
  const connectedCount = skills.filter(skill => skill.available).length;
  const currentScope = scope;
  const pageRange = { start: Number(rangeStart), end: Number(rangeEnd) };
  const rangeError = currentScope === 'range' ? pageRangeError(pageRange, book.totalPages) : '';
  const scopeError = rangeError || (currentScope === 'selection' && !selectedText ? '请先在教材上拖选文字，或改用“指定页码”。' : '');
  const trimmedPrompt = prompt.trim();
  const parsedSlash = parseSlashCommand(trimmedPrompt);
  const slashCommand = parsedSlash?.command;
  const btwCommand = slashCommand?.command === 'btw';
  const btwQuestion = btwCommand ? parsedSlash?.rest || '' : '';
  const commandQuery = commandQueryFromInput(prompt);
  const slashMenuOpen = skillsOpen && commandQuery !== null;
  const filteredCommands = commandQuery !== null && skillsOpen
    ? slashCommands
      .map((command, order) => ({ command, order, rank: slashCommandMatchRank(command, commandQuery) }))
      .filter(item => item.rank >= 0)
      .sort((a, b) => a.rank - b.rank || a.order - b.order)
      .map(item => item.command)
    : [];
  const highlightedIndex = filteredCommands.length ? Math.min(commandIndex, filteredCommands.length - 1) : 0;
  const btwSendable = Boolean(btwCommand && !scopeError);
  // 工具命令只对本次请求生效。未选教材范围时借用当前页作为命令的默认范围，不改动范围选择。
  const requestScope: Scope = slashCommand?.defaultPage && currentScope === 'none' ? 'page' : currentScope;
  const turnSkillId = slashCommand?.skillId || 'chat';
  const selectedInfo = skills.find(skill => skill.id === turnSkillId);
  const textbookTask = ['slides', 'mindmap', 'knowledge-graph', 'video'].includes(turnSkillId)
    || ['slides', 'mindmap', 'knowledge-graph', 'video'].includes(contextArtifact?.kind || '');

  useEffect(() => {
    if (!props.referenceQuestionId) return;
    setScope('none'); setSkillsOpen(false); setModelMenuOpen(false); input.current?.focus();
  }, [props.referenceQuestionId]);

  useEffect(() => { if (selectedText) setScope('selection'); else setScope(current => current === 'selection' ? 'none' : current); }, [selectedText]);
  useEffect(() => {
    const container = conversation.current;
    if (container?.clientHeight && stickToBottom.current) {
      container.scrollTo({ top: messages.length ? container.scrollHeight : 0, behavior: 'instant' });
      setShowScrollToBottom(false);
    }
  }, [messages]);
  function updateConversationScrollState() {
    const container = conversation.current;
    if (!container) return;
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    stickToBottom.current = atBottom;
    setShowScrollToBottom(!atBottom);
  }
  function scrollConversationToBottom() {
    const container = conversation.current;
    if (!container) return;
    stickToBottom.current = true;
    setShowScrollToBottom(false);
    container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
  }
  useEffect(() => {
    const container = conversation.current;
    if (!container) return;
    let wasVisible = container.clientHeight > 0;
    const observer = new ResizeObserver(() => {
      const isVisible = container.clientHeight > 0;
      if (isVisible && !wasVisible && stickToBottom.current) container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
      wasVisible = isVisible;
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { setPrompt(''); setScope('none'); setRangeStart(String(page)); setRangeEnd(String(page)); setTemplateId(''); setKnowledgeGraphDetail('overview'); setSkillsOpen(false); setReferencesOpen(false); setModelMenuOpen(false); }, [book.id]);

  // 本轮任务结束后把焦点交还输入框：用户常在生成过程中先把下一句想好，
  // 结束时直接回车就能发出去，不用再点一次鼠标。
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy && input.current) {
      input.current.focus();
      const end = input.current.value.length;
      input.current.setSelectionRange(end, end);
    }
    wasBusy.current = busy;
  }, [busy]);

  // 命令菜单是浮层：点击外部或按 Esc 收起；点回输入框不算外部。
  useEffect(() => {
    if (!skillsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (skillMenu.current?.contains(target) || target === input.current) return;
      setSkillsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setSkillsOpen(false); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown); };
  }, [skillsOpen]);

  // 资料菜单里的删除只改本轮选择，不碰课程文件；菜单卸载时收起来，避免下次误弹。
  useEffect(() => {
    if (!referencesOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (referenceMenu.current?.contains(event.target as Node)) return;
      setReferencesOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setReferencesOpen(false); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown); };
  }, [referencesOpen]);
  useEffect(() => { if (!props.references.length) setReferencesOpen(false); }, [props.references.length]);

  useEffect(() => {
    if (!slashMenuOpen || !filteredCommands.length) return;
    const activeId = `slash-command-${filteredCommands[highlightedIndex].command}`;
    document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [slashMenuOpen, commandQuery, highlightedIndex, filteredCommands.length]);

  function insertSlashCommand(command: SlashCommand) {
    const next = `/${command.command} `;
    setPrompt(next);
    setCommandIndex(0);
    setSkillsOpen(false);
    requestAnimationFrame(() => {
      const element = input.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(next.length, next.length);
    });
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.items)
      .filter(item => item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (!files.length) return;
    event.preventDefault();
    const available = Math.max(0, PROMPT_IMAGE_LIMIT - props.images.length);
    if (!available) { setImageError(`每轮最多附加 ${PROMPT_IMAGE_LIMIT} 张图片。`); return; }
    setImageError('');
    void Promise.all(files.slice(0, available).map(createPromptImage))
      .then(images => images.forEach(props.onAddImage))
      .catch(error => setImageError(error instanceof Error ? error.message : '图片处理失败，请重试。'));
  }

  function submit() {
    // 菜单正在显示匹配项时，回车/Tab 先用于选择命令；无匹配项时输入的就是普通问题。
    if (slashMenuOpen && filteredCommands.length) return;
    const message = trimmedPrompt || (props.images.length ? '请分析我附上的图片。' : '');
    if (!message || scopeError) return;
    // /btw 旁支：用当前范围、选文、资料和附件问一句，优先开独立小窗，不进主线对话。
    // 必须放在 busy 判断之前，才能在主对话生成期间继续使用。
    if (btwCommand) {
      // 不带问题也允许打开旁支控制台；带问题则把问题作为首条消息带过去。
      // 只有主线 Agent 运行时允许并行旁支；其它忙碌状态仍等待当前操作完成。
      if (busy && !props.running) return;
      if (!props.onBtw) return;
      props.onBtw(btwQuestion, {
        skillId: 'chat', modeTitle: '自由问答', scope: currentScope,
        ...(currentScope === 'range' ? { pageRange } : {}),
        images: props.images,
      });
      setPrompt('');
      setImageError('');
      setSkillsOpen(false);
      return;
    }
    // 主线还在运行：按 Enter 不再只是暂存，而是加入主线的待发送队列。
    // 队列成功后清空输入；失败时保留文字，避免用户重写。
    if (props.running) {
      if (!props.onQueue || queueing.current) return;
      queueing.current = true;
      setImageError('');
      const submitted = prompt;
      void props.onQueue(turnSkillId, message, requestScope, slashCommand?.command === 'knowledge-graph' ? knowledgeGraphDetail : undefined, slashCommand?.command === 'slides' ? templateId || undefined : undefined, requestScope === 'range' ? pageRange : undefined, props.images)
        .then(queued => {
          if (!queued) return;
          setPrompt(current => current === submitted ? '' : current);
          setSkillsOpen(false);
        })
        .catch(() => { /* 主线已提示失败；保留输入，避免用户重写。 */ })
        .finally(() => { queueing.current = false; });
      return;
    }
    if (busy) return;
    props.onSend(turnSkillId, message, requestScope, slashCommand?.command === 'knowledge-graph' ? knowledgeGraphDetail : undefined, slashCommand?.command === 'slides' ? templateId || undefined : undefined, requestScope === 'range' ? pageRange : undefined, props.images);
    setPrompt('');
    setSkillsOpen(false);
  }

  const header = (
    <header className="copilot-header">
      <div className="copilot-header-actions"><button className={`icon-button pane-max-button${props.copilotFocused ? ' is-active' : ''}`} title={props.copilotFocused ? '恢复 Copilot 与教材并排' : '最大化 Copilot'} aria-label={props.copilotFocused ? '恢复 Copilot 与教材并排' : '最大化 Copilot'} onClick={props.onToggleCopilotFocus}>{props.copilotFocused ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button><div className="font-scale" role="group" aria-label="调整文字大小"><button className="icon-button" title="缩小文字" aria-label="缩小文字" onClick={() => props.onScale(SCALES[Math.max(0, SCALES.indexOf(props.scale) - 1)] ?? 1)} disabled={props.scale <= SCALES[0]}>A−</button><button className="icon-button" title="放大文字" aria-label="放大文字" onClick={() => props.onScale(SCALES[Math.min(SCALES.length - 1, SCALES.indexOf(props.scale) + 1)] ?? 1)} disabled={props.scale >= SCALES[SCALES.length - 1]}>A+</button></div><button className="icon-button" title="历史对话" aria-label="历史对话" onClick={props.onHistory} disabled={busy}><History size={17} /></button><button className="icon-button" title="新建对话" aria-label="新建对话" onClick={props.onReset} disabled={busy || !messages.length}><Plus size={19} /></button></div>
    </header>
  );

  return <aside className="copilot-panel" aria-label="课程 Copilot" id="course-copilot" style={{ '--cp-scale': props.scale } as CSSProperties}>
    {compactHeader ? createPortal(header, headerSlot!) : header}

    <div className="copilot-conversation">
      <div className="copilot-scroll" ref={conversation} onScroll={updateConversationScrollState}>
        {messages.length === 0 ? <div className="copilot-welcome">
          <span className="welcome-spark"><Sparkles size={24} strokeWidth={1.5} /></span>
          <h2>带着问题，读懂这一页</h2>
          <p>默认自由问答。输入 / 调用一次工具，或选中教材中的内容，<br />把你的疑问留在这里。</p>
          <div className="starter-prompts">
            <button onClick={() => { setPrompt('/explain 这部分内容的核心思想是什么？请用一个直观的例子解释。'); setScope(current => current === 'none' ? 'page' : current); setSkillsOpen(false); input.current?.focus(); }}>这部分的核心思想是什么？<ArrowUpRight size={15} /></button>
            <button onClick={() => { setPrompt('学习当前内容前，需要先掌握哪些知识？'); setScope(current => current === 'none' ? 'page' : current); setSkillsOpen(false); input.current?.focus(); }}>我需要先掌握哪些知识？<ArrowUpRight size={15} /></button>
          </div>
        </div> : <ConversationMessages messages={messages} book={book} busy={busy} onArtifact={props.onArtifact} onRegenerate={props.onRegenerate} />}
      </div>
      {showScrollToBottom && <button className="copilot-scroll-to-bottom" onClick={scrollConversationToBottom} aria-label="回到底部" title="回到底部"><ArrowDown size={15} />回到底部</button>}
    </div>

    {props.btw && <section className="btw-card" aria-label="旁支对话">
      <header className="btw-head">
        <span className="btw-title"><CornerDownLeft size={13} />旁支对话<small>不进入主线对话，关闭即消失</small></span>
        <button type="button" className="text-button" aria-label="关闭旁支对话" onClick={props.onCloseBtw}><X size={14} /></button>
      </header>
      <p className="btw-question">{props.btw.prompt}</p>
      {props.btw.thinking ? <details className="btw-thinking">
        <summary>思考过程（{props.btw.thinking.length} 字）</summary>
        <div>{props.btw.thinking}</div>
      </details> : null}
      {props.btw.content && <Markdown book={book}>{props.btw.content}</Markdown>}
      {props.btw.actions?.length ? <div className="btw-card-actions" aria-label="旁支执行的动作">
        {props.btw.actions.map(action => <div key={action.id} className={`btw-card-action is-${action.status}`}>
          <strong>{action.label}</strong><span>{action.summary}</span>
        </div>)}
      </div> : null}
      {props.btw.status === 'running' && <p className="btw-status"><LoaderCircle size={13} className="spin" />{props.btw.progress || '正在回答…'}</p>}
      {(props.btw.status === 'error' || props.btw.status === 'stopped') && <p className={`btw-status${props.btw.status === 'error' ? ' is-error' : ''}`}><AlertCircle size={13} />{props.btw.progress || (props.btw.status === 'stopped' ? '已停止。' : '旁支对话失败。')}</p>}
    </section>}

    <div className="composer-area">
      {props.running && props.mainStatus === 'pausing' && <p className="composer-queue-note is-control" role="status">正在等待当前助手步骤结束，随后暂停；需要立刻停住请按停止。</p>}
      {props.running && props.mainStatus === 'paused' && <p className="composer-queue-note is-control" role="status">主线已暂停。已经读过的教材、工具结果和当前回答都会保留；点继续按钮从同一会话接着跑。</p>}
      {props.running && props.mainStatus === 'stopping' && <p className="composer-queue-note is-control" role="status">正在停止主线；队列会在停止后自动继续。</p>}
      {props.mainControlNotice && <p className="composer-queue-note is-control" role="status">{props.mainControlNotice}</p>}
      <MainQueue
        items={props.mainQueue || []}
        status={props.mainStatus || 'idle'}
        held={Boolean(props.mainQueueHold)}
        busy={Boolean(props.queueOpsBusy)}
        onLoadPrompt={props.onLoadQueuePrompt || (async () => { throw new Error('队列操作暂不可用。'); })}
        onEdit={props.onEditQueue || (async () => false)}
        onRemove={props.onRemoveQueue || (() => {})}
        onMove={props.onMoveQueue || (() => {})}
        onContinue={() => props.onContinueQueue?.()}
        onStopAll={props.onStopAllQueue}
      />
      {props.references.length > 0 && <div className="composer-references" aria-label="本轮参考的教材与资料">
        <span title={book.title}>教材</span>
        {!textbookTask && <div className="composer-reference-control" ref={referenceMenu}>
          <button type="button" className="composer-reference-trigger" aria-expanded={referencesOpen} aria-haspopup="true" title="查看并移除本轮使用的资料" onClick={() => { setReferencesOpen(open => !open); setModelMenuOpen(false); }}>
            {props.references.length} 份资料<ChevronDown size={11} />
          </button>
          {referencesOpen && <div className="composer-reference-menu" role="group" aria-label="本轮使用的辅助资料">
            <div className="composer-reference-head"><strong>本轮资料</strong><small>移除只影响之后的提问，不会删除课程里的资料。</small></div>
            <div className="composer-reference-list">
              {props.references.map(reference => <div className="composer-reference-item" key={reference.id}>
                <FileText size={13} />
                <span title={reference.title}>{reference.title}</span>
                <button type="button" className="composer-reference-remove" aria-label={`移除资料：${reference.title}`} title="本轮不再使用" onClick={() => props.onRemoveReference(reference.id)}><X size={13} /></button>
              </div>)}
            </div>
            <button type="button" className="composer-reference-manage" onClick={() => { setReferencesOpen(false); props.onShowReferences(); }}>
              <LibraryBig size={14} />管理全部资料
            </button>
          </div>}
        </div>}
      </div>}
      {contextArtifact && <div className="selection-context artifact-context"><FileSliders size={14} /><span title={contextArtifact.title}>正在讨论：{contextArtifact.title}</span><button className="icon-button" onClick={props.onClearArtifact} aria-label="清除资料上下文"><X size={14} /></button></div>}
      {selectedText && <div className="selection-context"><Quote size={14} /><span title={selectedText}>{currentScope === 'selection' ? '本轮选文：' : '已选文字（本轮未使用）：'}{selectedText}</span><button className="icon-button" onClick={props.onClearSelection} aria-label="清除选中内容"><X size={14} /></button></div>}
      <div className="composer">
        {slashCommand?.command === 'slides' && <label className="slide-template-picker">课件模板
          <select aria-label="课件模板" value={templateId} disabled={busy} onChange={event => setTemplateId(event.target.value)}>
            <option value="">沿用原模板 · 新建用白底深蓝</option>
            {selectedInfo?.templates?.map(template => <option key={template.id} value={template.id}>{template.title}</option>)}
          </select>
          {templateId && <small>{selectedInfo?.templates?.find(template => template.id === templateId)?.description}</small>}
        </label>}
        <div className="composer-options">{slashCommand?.command === 'knowledge-graph' && <label className="scope-picker knowledge-detail-picker" title="概览突出核心关系；详细展开范围内的概念与关系，并记录覆盖情况。"><select aria-label="知识图谱详细程度" value={knowledgeGraphDetail} onChange={event => setKnowledgeGraphDetail(event.target.value as KnowledgeGraphDetail)}><option value="overview">概览</option><option value="detailed">详细</option></select><ChevronDown size={12} /></label>}</div>
        {currentScope === 'range' && <fieldset className="page-range-picker" disabled={busy}>
          <legend>教材 PDF 页码</legend>
          <div><label>起始页<input type="number" inputMode="numeric" min="1" max={book.totalPages} step="1" aria-label="起始页" aria-invalid={Boolean(rangeError)} aria-describedby="page-range-note" value={rangeStart} onChange={event => setRangeStart(event.target.value)} /></label><span>—</span><label>结束页<input type="number" inputMode="numeric" min="1" max={book.totalPages} step="1" aria-label="结束页" aria-invalid={Boolean(rangeError)} aria-describedby="page-range-note" value={rangeEnd} onChange={event => setRangeEnd(event.target.value)} /></label></div>
          <p id="page-range-note" className={rangeError ? 'scope-error' : ''} role={rangeError ? 'alert' : undefined}>{rangeError || `将处理第 ${pageRange.start}–${pageRange.end} 页，共 ${pageRange.end - pageRange.start + 1} 页（PDF 页序，不是书内页码）。`}</p>
        </fieldset>}
        {currentScope === 'selection' && !selectedText && <div className="selection-help"><p>在教材上拖选文字即可引用。连续多页或扫描教材，请用“指定页码”。</p><button className="text-button" onClick={props.onShowTextbook}>去教材选文字</button><button className="text-button" onClick={() => setScope('range')}>改用指定页码</button></div>}
        {currentScope === 'page' && <p className="scope-summary">本轮范围：PDF 第 {page} 页</p>}
        <textarea ref={input} value={prompt}
          onChange={event => {
            const value = event.target.value;
            setPrompt(value);
            setSkillsOpen(commandQueryFromInput(value) !== null);
            setCommandIndex(0);
          }}
          onFocus={() => { setReferencesOpen(false); setModelMenuOpen(false); }}
          onPaste={handlePaste}
          className={busy && prompt.trim() && !btwCommand ? 'is-queued' : undefined}
          placeholder={props.images.length ? '关于这些图片，你想了解什么？' : props.running ? `${props.mainStatus === 'paused' ? '主线已暂停' : '主线运行中'}：按 Enter 加入待发送队列；输入 /btw 可旁支提问…` : busy ? '请稍候，当前操作完成后即可发送…' : '关于这本教材，你想了解什么？输入 / 调用工具，默认自由问答'}
          aria-label="向 Copilot 输入要求，输入斜杠可调用本次工具"
          aria-controls={slashMenuOpen ? 'slash-command-menu' : undefined}
          aria-activedescendant={slashMenuOpen && filteredCommands.length ? `slash-command-${filteredCommands[highlightedIndex].command}` : undefined}
          title="可用 Ctrl+V 粘贴图片，或点教材工具栏的相机按钮添加当前页；输入 / 调用工具，工具只对本次提问生效；输入 /btw 可在主线运行时继续旁支提问"
          rows={1}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (slashMenuOpen && filteredCommands.length) {
              if (event.key === 'ArrowDown') { event.preventDefault(); setCommandIndex((highlightedIndex + 1) % filteredCommands.length); return; }
              if (event.key === 'ArrowUp') { event.preventDefault(); setCommandIndex((highlightedIndex - 1 + filteredCommands.length) % filteredCommands.length); return; }
              if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) { event.preventDefault(); insertSlashCommand(filteredCommands[highlightedIndex]); return; }
              if (event.key === 'Escape') { event.preventDefault(); setSkillsOpen(false); return; }
            }
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(); }
          }} />
        {props.images.length > 0 && <div className="image-attachments" aria-label="本轮图片附件">{props.images.map((image, index) => <div className="image-attachment" key={image.id}><img src={promptImageUrl(image)} alt={`本轮图片 ${index + 1}`} /><button type="button" className="image-attachment-remove" onClick={() => props.onRemoveImage(image.id)} aria-label={`移除图片 ${index + 1}`} title="移除图片"><X size={12} /></button></div>)}</div>}
        {imageError && <p className="image-attachment-error" role="alert">{imageError}</p>}
        {props.running && btwCommand && !scopeError && <p className="composer-queue-note" role="status">{btwQuestion ? '旁支提问：按 Enter 发送，主线任务继续运行，回答不会进入主线对话。' : '旁支控制台：按 Enter 打开小窗，查看主线实况。'}</p>}
        {props.running && !btwCommand && trimmedPrompt && <p className="composer-queue-note" role="status">主线正在运行：按 Enter 会把这条消息加入待发送队列（保留当前范围、资料和图片），可在输入框上方查看和调整。</p>}
        {slashCommand?.defaultPage && currentScope === 'none' && !busy && <p className="composer-queue-note" role="status">本次 /{slashCommand.command} 将按当前页处理，不改变你的范围设置。</p>}
        {slashMenuOpen && <div className="skill-menu" ref={skillMenu}>
          <div className="skill-menu-items" id="slash-command-menu" role="listbox" aria-label="斜杠命令">
            {filteredCommands.length ? filteredCommands.map((command, index) => {
              const pending = command.skillId !== 'chat' && !skills.find(item => item.id === command.skillId)?.available;
              const selected = index === highlightedIndex;
              return <button key={command.command} id={`slash-command-${command.command}`} type="button" role="option" aria-selected={selected} className={`skill-menu-item${selected ? ' active' : ''}`} onMouseEnter={() => setCommandIndex(index)} onClick={() => insertSlashCommand(command)} title={pending ? `${command.title}尚待接入，可以先填写要求` : command.subtitle}>
                <span className={`tool-icon tool-${command.command}`}><command.icon size={16} /></span>
                <span className="tool-copy"><strong><span className="skill-menu-command">/{command.command}</span><span className="skill-menu-title">{command.title}</span></strong><small>{command.subtitle}</small></span>
                {pending && <span className="pending-dot" aria-label="待接入" />}
              </button>;
            }) : <div className="skill-menu-empty">没有匹配的命令；按 Enter 会作为普通问题发送。</div>}
          </div>
          <div className="skill-menu-note" role="note">工具只对本次提问生效，不影响默认的自由问答。</div>
        </div>}
        <div className="composer-bottom"><div className="composer-options"><ModelThinkingPicker model={props.model} models={props.models} thinkingLevel={thinkingLevel} open={modelMenuOpen} onOpenChange={onModelMenuOpenChange} onModelChange={props.onModelChange} onThinkingLevel={setThinkingLevel} disabled={busy} /><div className="scope-tags">{(() => { const allScopes = [['page', '当前页'], ['section', '当前节'], ['chapter', '当前章'], ['range', '指定页码'], ['selection', '选中文字'], ['book', '整本教材'], ['none', '无范围']] as const; const currentLabel = allScopes.find(([v]) => v === currentScope)?.[1] || '无范围'; return <div className="scope-dropdown"><button className="scope-tag active" disabled={busy} onClick={() => { setScopeOpen(!scopeOpen); setModelMenuOpen(false); }}>{currentLabel}<ChevronDown size={12} className={scopeOpen ? 'flip-up' : ''} /></button>{scopeOpen && <div className="scope-menu">{allScopes.map(([value, label]) => <button key={value} className={`scope-tag ${currentScope === value ? 'active' : ''}`} disabled={busy} onClick={() => { setScope(value); setScopeOpen(false); }}>{label}</button>)}</div>}</div>; })()}</div></div><div className="composer-actions"><button className="connection-note" onClick={props.onSettings} title="查看已连接的学习工具"><span className={`status-dot ${connectedCount ? 'online' : ''}`} />{connectedCount ? `${connectedCount} 个工具` : '工具待接入'}<ArrowUpRight size={11} /></button>{props.running ? <>{btwSendable && <button className="send-button" onClick={submit} aria-label={btwQuestion ? '发送旁支提问' : '打开旁支控制台'} title={btwQuestion ? '发送旁支提问（Enter），主线任务继续运行' : '打开旁支控制台（Enter）'}><ArrowUp size={19} /></button>}{(props.mainStatus === 'running' || props.mainStatus === 'pausing' || props.mainStatus === 'paused') && <button
              type="button"
              className="run-control-button"
              disabled={!props.onPause && !props.onResume}
              onClick={props.mainStatus === 'running' ? props.onPause : props.onResume}
              aria-label={props.mainStatus === 'running' ? '在当前步骤结束后暂停主线' : props.mainStatus === 'paused' ? '继续主线' : '取消暂停'}
              title={props.mainStatus === 'running' ? '在当前助手步骤结束后暂停，不打断正在输出的内容' : props.mainStatus === 'paused' ? '从同一个会话继续主线' : '取消已请求的暂停，继续运行'}
            >{props.mainStatus === 'running' ? <Pause size={14} /> : <Play size={14} />}</button>}<button className="send-button" onClick={props.onStop} aria-label="停止当前主线" title="立即停止当前主线；队列会在停止后自动继续"><Square size={15} fill="currentColor" /></button></> : <button className="send-button" onClick={submit} disabled={busy || (slashMenuOpen && filteredCommands.length > 0) || (!prompt.trim() && !props.images.length) || Boolean(scopeError)} aria-label="发送要求" title="发送（Enter），Shift + Enter 换行"><ArrowUp size={19} /></button>}</div></div>
      </div>
    </div>
  </aside>;
}
