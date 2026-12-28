import test from 'node:test';
import assert from 'node:assert/strict';
import { MainRunHub, summarizeToolArgs } from '../server/main-run-hub.mjs';

const COURSE = 'course-1';
const CONVERSATION = 'conversation-1';

function baseRequest(prompt = '整理这一页') {
  return {
    skillId: 'chat',
    prompt,
    book: { id: COURSE },
    scope: 'page',
    page: 1,
    history: [],
  };
}

function begin(hub, runId = 'run-1') {
  const controller = new AbortController();
  hub.beginRun({
    courseId: COURSE, conversationId: CONVERSATION, runId,
    request: baseRequest(), controller,
  });
  return { controller };
}

test('工具参数摘要保留关键信息并隐藏常见凭证', () => {
  assert.equal(
    summarizeToolArgs('read_pdf_pages', { path: 'D:/资料/真题.pdf', start: 2, end: 4 }),
    '第 2–4 页 · 附原页图片 · D:/资料/真题.pdf',
  );
  assert.match(summarizeToolArgs('powershell', { command: 'node x.mjs token=abc --api-key sk-123' }), /token=\[已隐藏\]/);
  assert.match(summarizeToolArgs('powershell', { command: 'curl -H "Authorization: Bearer sk-secret" https://example.test' }), /Authorization=\[已隐藏\]/);
  assert.doesNotMatch(summarizeToolArgs('powershell', { command: 'curl -H "Authorization: Bearer sk-secret" https://example.test' }), /sk-secret/);
  assert.equal(summarizeToolArgs('write_file', { path: 'notes/a.md', content: '很长的正文' }), 'path: notes/a.md');
});

test('主线快照给出真实工具名、参数摘要和失败状态', () => {
  const hub = new MainRunHub();
  begin(hub);
  hub.noteTurnStart('run-1');
  hub.noteToolStart('run-1', {
    toolCallId: 'tool-1', toolName: 'read_pdf_pages',
    args: { path: '真题.pdf', start: 31, end: 31, images: 'pages' },
  });
  hub.noteToolEnd('run-1', { toolCallId: 'tool-1', isError: false });
  hub.noteToolStart('run-1', {
    toolCallId: 'tool-2', toolName: 'powershell',
    args: { command: 'node read.mjs --token sk-xyz' },
  });
  hub.noteToolEnd('run-1', { toolCallId: 'tool-2', isError: true });

  const snapshot = hub.snapshot(COURSE, CONVERSATION);
  const tools = snapshot.run.steps[0].tools;
  assert.equal(tools[0].name, 'read_pdf_pages');
  assert.equal(tools[0].label, '读取 PDF 原页');
  assert.equal(tools[0].summary, '第 31 页 · 附原页图片 · 真题.pdf');
  assert.equal(tools[0].isError, false);
  assert.equal(tools[1].name, 'powershell');
  assert.equal(tools[1].isError, true);
  assert.match(tools[1].summary, /--token \[已隐藏\]/);

  const agentSnapshot = hub.agentSnapshot(COURSE, CONVERSATION);
  assert.deepEqual(agentSnapshot.run.steps[0].tools.map((tool) => tool.summary), [
    '第 31 页 · 附原页图片 · 真题.pdf',
    'command: node read.mjs --token [已隐藏]',
  ]);
});
