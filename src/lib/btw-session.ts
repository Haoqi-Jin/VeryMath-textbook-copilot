import type { Artifact, Book, Chapter, KnowledgeGraphDetail, PageRange, PromptImage, Scope, SkillId, ThinkingLevel } from './types';

// 旁支小窗的启动数据。它只用于跨窗口传一次上下文，不写入课程记录。
export interface BtwSeed {
  version: 1;
  branchId: string;
  createdAt: number;
  book: Book;
  // 主线对话的绑定；旧版本留下的小窗种子可能没有这个字段。
  conversationId?: string;
  skillId: SkillId;
  modeTitle: string;
  prompt: string;
  chapter?: Chapter;
  page: number;
  scope: Scope;
  pageRange?: PageRange;
  selectionPages?: PageRange;
  selectedText: string;
  pageText: string;
  referenceIds: string[];
  references: { id: string; title: string }[];
  artifact?: Artifact;
  knowledgeGraphDetail?: KnowledgeGraphDetail;
  templateId?: string;
  thinkingLevel: ThinkingLevel;
  images: PromptImage[];
  history: { role: 'user' | 'assistant'; content: string }[];
  theme?: string;
}

const seedKey = (branchId: string) => `verymath-btw:${branchId}`;

export function btwWindowUrl(branchId: string): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('view', 'btw');
  url.searchParams.set('branch', branchId);
  return url.toString();
}

// 先用 localStorage 把上下文交给新窗口；小窗口打开后会把它转到自己的
// sessionStorage，这样刷新小窗还能恢复，但关闭小窗或重启应用后不会留下内容。
function writeBtwSeed(seed: BtwSeed): boolean {
  try {
    localStorage.setItem(seedKey(seed.branchId), JSON.stringify(seed));
    return true;
  } catch {
    return false;
  }
}

export function discardBtwSeed(branchId: string): void {
  try { localStorage.removeItem(seedKey(branchId)); } catch { /* 存储不可用时无需清理 */ }
}

export function openBtwWindow(seed: BtwSeed): boolean {
  if (!writeBtwSeed(seed)) return false;
  let child: Window | null = null;
  try {
    child = window.open(btwWindowUrl(seed.branchId), `verymath-btw-${seed.branchId}`, 'popup=yes,width=460,height=700,resizable=yes,scrollbars=yes');
  } catch {
    child = null;
  }
  if (child) return true;
  discardBtwSeed(seed.branchId);
  return false;
}

export function takeBtwSeed(branchId: string): BtwSeed | null {
  if (!branchId) return null;
  const key = seedKey(branchId);
  try {
    const local = localStorage.getItem(key);
    const raw = local ?? sessionStorage.getItem(key);
    if (!raw) return null;
    const seed = JSON.parse(raw) as BtwSeed;
    if (!seed || seed.version !== 1 || seed.branchId !== branchId) return null;
    try { sessionStorage.setItem(key, raw); } catch { /* 刷新恢复失败时仍可继续当前对话 */ }
    if (local) localStorage.removeItem(key);
    return seed;
  } catch {
    return null;
  }
}
