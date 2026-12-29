import type { ThinkingLevel } from './types';

export const THINKING_LEVEL_ORDER: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const thinkingLevelLabels: Record<ThinkingLevel, string> = {
  off: '不思考',
  minimal: '思考·极低',
  low: '思考·低',
  medium: '思考·中',
  high: '思考·高',
  xhigh: '思考·超高',
  max: '思考·最高',
};

// 输入框底栏空间有限，按钮上只保留档位本身；完整说明放在菜单和提示里。
const thinkingShortLabels: Record<ThinkingLevel, string> = {
  off: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};

export function thinkingLabel(level: ThinkingLevel) {
  return thinkingLevelLabels[level] || thinkingLevelLabels.off;
}

export function thinkingShortLabel(level: ThinkingLevel) {
  return thinkingShortLabels[level] || thinkingShortLabels.off;
}

// 用户切换模型时保留原思考档位；新模型没有该档位时，优先向上取最接近的档位，
// 到顶后再向下找。这与 Pi 的 clampThinkingLevel 行为保持一致，避免发送模型不认识的值。
export function resolveThinkingLevel(current: ThinkingLevel, supported: ThinkingLevel[]): ThinkingLevel {
  const available = THINKING_LEVEL_ORDER.filter(level => supported.includes(level));
  if (!available.length) return current;
  if (available.includes(current)) return current;
  const currentRank = THINKING_LEVEL_ORDER.indexOf(current);
  const higher = available.find(level => THINKING_LEVEL_ORDER.indexOf(level) >= currentRank);
  if (higher) return higher;
  return available[available.length - 1];
}

// 思考强度是浏览器本地偏好：刷新、重开页面后仍沿用上次选择；没选过时默认开「高」。
export const THINKING_LEVEL_STORAGE_KEY = 'course:thinking-level';
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'high';

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

function browserStorage(): PreferenceStorage | undefined {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVEL_ORDER as readonly string[]).includes(value);
}

export function readStoredThinkingLevel(storage: PreferenceStorage | undefined = browserStorage()): ThinkingLevel | null {
  try {
    const raw = storage?.getItem(THINKING_LEVEL_STORAGE_KEY);
    return isThinkingLevel(raw) ? raw : null;
  } catch { return null; }
}

export function writeStoredThinkingLevel(level: ThinkingLevel, storage: PreferenceStorage | undefined = browserStorage()): void {
  try { storage?.setItem(THINKING_LEVEL_STORAGE_KEY, level); } catch { /* 存储不可用时仅本次会话生效 */ }
}
