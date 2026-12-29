import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_THINKING_LEVEL, THINKING_LEVEL_STORAGE_KEY,
  readStoredThinkingLevel, resolveThinkingLevel, writeStoredThinkingLevel,
} from '../src/lib/model-thinking.ts';

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: key => (map.has(key) ? map.get(key) : null), setItem: (key, value) => { map.set(key, String(value)); } };
}

test('没有保存过偏好时默认使用「高」，且 readStoredThinkingLevel 返回 null 交给调用方回退', () => {
  assert.equal(DEFAULT_THINKING_LEVEL, 'high');
  assert.equal(THINKING_LEVEL_STORAGE_KEY, 'course:thinking-level');
  assert.equal(readStoredThinkingLevel(memoryStorage()), null);
});

test('用户选过的档位会写入存储并能在刷新后读回', () => {
  const storage = memoryStorage();
  writeStoredThinkingLevel('max', storage);
  assert.equal(readStoredThinkingLevel(storage), 'max');
  writeStoredThinkingLevel('off', storage);
  assert.equal(readStoredThinkingLevel(storage), 'off');
});

test('存储里的非法值被忽略，回退到默认档位', () => {
  assert.equal(readStoredThinkingLevel(memoryStorage({ 'course:thinking-level': 'turbo' })), null);
  assert.equal(readStoredThinkingLevel(memoryStorage({ 'course:thinking-level': '' })), null);
});

test('存储不可用时不抛错', () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.equal(readStoredThinkingLevel(broken), null);
  assert.doesNotThrow(() => writeStoredThinkingLevel('high', broken));
  assert.equal(readStoredThinkingLevel(undefined), null);
});

test('切到不支持思考的模型时降到 off，切回支持思考的模型时恢复记住的偏好', () => {
  const storage = memoryStorage();
  writeStoredThinkingLevel('high', storage);
  const preferred = readStoredThinkingLevel(storage) ?? 'low';
  const ecnuLevels = ['off', 'low', 'high', 'max'];
  assert.equal(resolveThinkingLevel(preferred, ['off']), 'off');
  assert.equal(resolveThinkingLevel(preferred, ecnuLevels), 'high');
});
