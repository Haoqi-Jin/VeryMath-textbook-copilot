export type SkillId = 'chat' | 'textbook-parse' | 'explain' | 'quiz' | 'mindmap' | 'knowledge-graph' | 'slides' | 'video' | 'topic-pack-author';
export type Scope = 'page' | 'section' | 'chapter' | 'selection' | 'range' | 'book' | 'none';
export type KnowledgeGraphDetail = 'overview' | 'detailed';
// off 才是真正关闭；其余档位会向模型发送 reasoning_effort。
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface KnowledgeGraphEvidence {
  page: number;
  summary: string;
  location?: string;
}

export interface KnowledgeGraphCoverageItem {
  title: string;
  pages: number[];
  status: 'covered' | 'omitted' | 'unread';
  note: string;
}

export interface KnowledgeGraphCoverage {
  summary: string;
  items: KnowledgeGraphCoverageItem[];
}

export interface KnowledgeGraphNode {
  id: string;
  label: string;
  page?: number;
  originalLabel?: string;
  userText?: string;
  conceptKey?: string;
  type?: string;
  aliases?: string[];
  description?: string;
}

export interface KnowledgeGraphEdge {
  id?: string;
  source: string;
  target: string;
  label?: string;
  basis?: 'textbook' | 'inference';
  conditions?: string;
  evidence?: KnowledgeGraphEvidence[];
}

export interface PageRange { start: number; end: number }

export interface ArtifactSource {
  pageRange?: PageRange;
  scope: Scope;
  page: number;
  chapterId?: string;
  sectionId?: string;
}

export interface Chapter {
  id: string;
  title: string;
  page: number;
  level: number;
}

export interface Book {
  id: string;
  title: string;
  filename: string;
  url: string;
  totalPages?: number;
  chapters: Chapter[];
  initialPage?: number;
  local?: boolean;
  source?: 'included' | 'imported';
  directory?: string;
}

export interface PersonalSettings {
  activeCourseId?: string;
  columnWidths?: { sidebar?: number; copilot?: number };
  copilotScale?: number;
  /** 界面配色 id，取值见 src/lib/theme.ts（服务端也要同步白名单）。 */
  theme?: string;
}

export interface CourseReference {
  id: string;
  title: string;
  filename: string;
  description: string;
  size: number;
  format: string;
  createdAt: string;
  url: string;
  textIndex?: { status: 'pending' | 'queued' | 'processing' | 'ready' | 'error'; processedPages?: number; totalPages?: number; needsOcr?: boolean; message?: string; extractedAt?: string };
}

export interface ReferenceSearchResult {
  query: string; total: number; indexing: boolean; indexedDocuments: number; totalDocuments: number;
  hits: {
    referenceId: string; title: string; url: string; location: string; page?: number; slide?: number; paragraph?: number;
    source: 'text' | 'ocr'; snippet: string; matchStart: number; matchLength: number
  }[];
}

export interface StorageInfo { directory: string; settings: PersonalSettings }

export interface ReadingState {
  page: number;
  bookmarks: number[];
  notes: { id: string; page: number; content: string }[];
  conversationId: string;
  messages: Message[];
  artifacts: Artifact[];
}

export interface ConversationInfo { id: string; title: string; updatedAt: string; messageCount: number }

export interface SkillInfo {
  id: SkillId;
  title: string;
  description: string;
  available: boolean;
  templates?: { id: string; title: string; description: string }[];
}

export interface PromptImage {
  id: string;
  mimeType: 'image/jpeg';
  data: string;
}

export interface SkillRequest {
  skillId: SkillId;
  book: { id: string; title: string; filename: string; totalPages?: number; local?: boolean };
  chapter?: Chapter;
  page: number;
  scope: Scope;
  pageRange?: PageRange;
  selectedText: string;
  pageText: string;
  prompt: string;
  knowledgeGraphDetail?: KnowledgeGraphDetail;
  templateId?: string;
  artifact?: Artifact;
  referenceIds?: string[];
  // 队列会保留发送时的资料标题，随后重放时不必依赖主窗口当前选中的资料。
  referenceTitles?: { id: string; title: string; url: string }[];
  images?: Pick<PromptImage, 'mimeType' | 'data'>[];
  thinkingLevel?: ThinkingLevel;
  branch?: boolean;
  conversationId?: string;
  // 旁支“盯梢”自动接力检查：只允许排入有限条队列消息，不能做其他主线控制。
  watch?: { goal: string; round: number; maxRounds: number; maxQueueAdds: number };
  history: { role: 'user' | 'assistant'; content: string }[];
}

export interface QuizQuestion {
  id: string;
  prompt: string;
  knowledgePoint?: string;
  difficulty?: string;
  page?: number;
  hints?: string[];
  answer?: string;
  explanation?: string;
}

export type Artifact = (
  | { id: string; title: string; kind: 'quiz'; questions: QuizQuestion[] }
  | { id: string; title: string; kind: 'markdown'; content: string }
  | { id: string; title: string; kind: 'mindmap' | 'knowledge-graph'; nodes: KnowledgeGraphNode[]; edges: KnowledgeGraphEdge[]; schemaVersion?: 2; detailLevel?: KnowledgeGraphDetail; coverage?: KnowledgeGraphCoverage }
  | {
    id: string; title: string; kind: 'slides'; slides?: { title: string; content: string }[]; url?: string;
    chapters?: { title: string; url: string; filename?: string }[]; sourceUrl?: string; templateId?: string
  }
  | { id: string; title: string; kind: 'video' | 'file'; url: string; filename?: string }
) & { source?: ArtifactSource };

export type SkillEvent =
  | { type: 'progress'; message: string }
  | { type: 'text'; content: string }
  | { type: 'thinking'; content: string }
  | { type: 'artifact'; artifact: Artifact }
  | { type: 'action'; action: string; label: string; status: 'done' | 'error'; summary: string }
  | { type: 'done' }
  | { type: 'stopped'; message?: string }
  | { type: 'error'; message: string };

/** /btw 启动时的界面上下文：沿用主线的范围与附件；旁支固定走自由问答。 */
export interface BtwLaunchContext {
  skillId: SkillId;
  modeTitle?: string;
  scope: Scope;
  pageRange?: PageRange;
  knowledgeGraphDetail?: KnowledgeGraphDetail;
  templateId?: string;
  images?: PromptImage[];
}

/** 发送时的请求快照，用于“原地重新生成”：即使之后切换页码或选文，也能按原问题重跑。 */
export interface MessageRequest {
  skillId: SkillId;
  prompt: string;
  scope: Scope;
  page: number;
  pageRange?: PageRange;
  referenceIds: string[];
  selectedText?: string;
  pageText?: string;
  knowledgeGraphDetail?: KnowledgeGraphDetail;
  templateId?: string;
  artifactId?: string;
  thinkingLevel?: ThinkingLevel;
  imageCount?: number;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  references?: Pick<CourseReference, 'id' | 'title' | 'url'>[];
  skillId?: SkillId;
  startedAt?: number;
  status?: 'running' | 'done' | 'error' | 'stopped';
  progress?: string;
  artifacts?: Artifact[];
  /** 模型原生思考内容；只有开启了思考模式的模型才会产生。 */
  thinking?: string;
  /** 消息来源：旁支排入的队列消息会在主窗口显示来源。 */
  source?: 'user' | 'btw';
  request?: MessageRequest;
}
