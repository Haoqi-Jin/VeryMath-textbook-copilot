import test from 'node:test';
import assert from 'node:assert/strict';
import { MainRunHub, summarizeToolArgs, summarizeToolResult } from '../server/main-run-hub.mjs';
import { formatMainContext } from '../server/btw-context.mjs';
import { createBtwTools } from '../server/btw-tools.mjs';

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

function queueItem(prompt = '继续下一步') {
  return { prompt, request: { ...baseRequest(), prompt: '' } };
}

test('主线正常结束和主动停止后都会唤醒待发送队列，出错时先按住', () => {
  const hub = new MainRunHub();
  begin(hub);
  hub.addQueueItem({
    courseId: COURSE, conversationId: CONVERSATION, actor: 'user',
    item: queueItem(),
  });
  const before = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(before.queue.length, 1);
  assert.equal(before.dispatchVersion, 0);
  assert.equal(before.queueHold, false);

  hub.finishRun('run-1', { status: 'stopped' });
  let snapshot = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(snapshot.dispatchVersion, 1);
  assert.equal(snapshot.queueHold, false);

  begin(hub, 'run-2');
  hub.finishRun('run-2', { status: 'error', error: '模拟失败' });
  snapshot = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(snapshot.dispatchVersion, 1, '出错时不能自动拉起下一条');
  assert.equal(snapshot.queueHold, true);

  hub.requestContinue(COURSE, CONVERSATION, 'user');
  snapshot = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(snapshot.queueHold, false);
  assert.equal(snapshot.dispatchVersion, 2);
});

test('停止全部先按住队列，再中止当前任务；之后可显式继续', () => {
  const hub = new MainRunHub();
  const { controller } = begin(hub);
  hub.addQueueItem({
    courseId: COURSE, conversationId: CONVERSATION, actor: 'user',
    item: queueItem('排队的下一步'),
  });
  hub.stopAll(COURSE, CONVERSATION, 'user');
  assert.equal(controller.signal.aborted, true);
  let snapshot = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(snapshot.queueHold, true);
  assert.equal(snapshot.status, 'stopping');

  hub.finishRun('run-1', { status: 'stopped' });
  snapshot = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(snapshot.dispatchVersion, 0, '停止全部后继续跑的就不会自动发');

  hub.requestContinue(COURSE, CONVERSATION, 'user');
  snapshot = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(snapshot.queueHold, false);
  assert.equal(snapshot.dispatchVersion, 1);
});

test('主线空闲时旁支也能直接排入，队列立即获得派发信号', () => {
  const hub = new MainRunHub();
  hub.addQueueItem({
    courseId: COURSE, conversationId: CONVERSATION, actor: 'btw',
    item: queueItem('旁支安排的任务'),
  });
  const snapshot = hub.snapshot(COURSE, CONVERSATION);
  assert.equal(snapshot.status, 'idle');
  assert.equal(snapshot.queue.length, 1);
  assert.equal(snapshot.queue[0].source, 'btw');
  assert.equal(snapshot.dispatchVersion, 1);
});

test('旁支上下文会明确告知队列已被按住', () => {
  const text = formatMainContext({
    status: 'error', run: null, messages: [], artifacts: [], activities: [], queueHold: true,
    queue: [{ id: 'queue-1', source: 'btw', prompt: '继续下一章', contextSummary: '第 6 章' }],
  });
  assert.match(text, /待发队列已按住/);
  assert.match(text, /1\. \[旁支\] 继续下一章/);
});

test('空闲排队模板优先沿用上次主线上下文，没有运行时使用旁支继承上下文', () => {
  const hub = new MainRunHub();
  const fallback = { ...baseRequest(), branch: true, prompt: '旁支问题', history: [{ role: 'user', content: '旧历史' }], images: [{ mimeType: 'image/png', data: 'AA==' }], watch: { goal: '测试目标', round: 1, maxRounds: 3, maxQueueAdds: 1 } };
  const template = hub.getQueueRequestTemplate(COURSE, CONVERSATION, fallback);
  assert.equal(template.prompt, '');
  assert.equal(template.branch, undefined);
  assert.equal(template.watch, undefined);
  assert.deepEqual(template.history, []);
  assert.equal(template.images, undefined);
  assert.equal(template.book.id, COURSE);

  begin(hub, 'run-9');
  hub.noteTurnStart('run-9');
  const fromActive = hub.getQueueRequestTemplate(COURSE, CONVERSATION, fallback);
  assert.equal(fromActive.book.id, COURSE);
  hub.finishRun('run-9', { status: 'completed' });
  const fromLast = hub.getQueueRequestTemplate(COURSE, CONVERSATION, fallback);
  assert.equal(fromLast.book.id, COURSE);
  assert.equal(fromLast.branch, undefined);
});

test('上一轮工具结果摘录会脱敏、截断并只交给主线承接', () => {
  assert.equal(summarizeToolResult({ content: [{ type: 'text', text: '读到第 14 页正文，token=top-secret 结束。' }] }), '读到第 14 页正文，token=[已隐藏] 结束。');
  const hub = new MainRunHub();
  begin(hub, 'run-1');
  hub.noteTurnStart('run-1');
  hub.noteToolStart('run-1', { toolCallId: 'tool-1', toolName: 'read_pdf_pages', args: { path: 'Modern OS_6.pdf', start: 14, end: 14 } });
  const result = { content: [{ type: 'text', text: '读到第 14 页：死锁的四个必要条件，Authorization: Bearer very-secret-token' }, { type: 'image', data: 'base64' }] };
  hub.noteToolEnd('run-1', { toolCallId: 'tool-1', isError: false, result });
  hub.finishRun('run-1', { status: 'completed' });

  const journal = hub.getPreviousRunJournal(COURSE, CONVERSATION);
  assert.match(journal, /操作：chat/);
  assert.match(journal, /read_pdf_pages/);
  assert.match(journal, /死锁的四个必要条件/);
  assert.match(journal, /第 14 页/);
  assert.match(journal, /Authorization=\[已隐藏\]/);
  assert.doesNotMatch(journal, /very-secret-token|base64/);

  const publicText = JSON.stringify(hub.snapshot(COURSE, CONVERSATION)) + JSON.stringify(hub.agentSnapshot(COURSE, CONVERSATION));
  assert.doesNotMatch(publicText, /死锁的四个必要条件/, '工具结果摘录不能通过旁支快照泄露');
  assert.doesNotMatch(publicText, /resultPreview/);
});

test('自动接力只开放受限工具，且每轮最多排入一条', async () => {
  const watchCourse = 'course-watch-test';
  const watchConversation = 'conversation-watch-test';
  const tools = createBtwTools({
    courseId: watchCourse,
    conversationId: watchConversation,
    availableSkillIds: ['chat'],
    fallbackRequest: { ...baseRequest('盯梢测试'), book: { id: watchCourse } },
    watchMode: true,
    maxQueueAdds: 1,
  });
  assert.deepEqual(tools.map(tool => tool.name), ['main_status', 'read_artifact', 'read_reference', 'main_queue_add', 'watch_done']);

  const add = tools.find(tool => tool.name === 'main_queue_add');
  const first = await add.execute('call-1', { prompt: '根据第 14 页补一个死锁反例' });
  assert.notEqual(first.isError, true);
  const second = await add.execute('call-2', { prompt: '再来一条' });
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, /已达到自动接力预算/);

  const done = tools.find(tool => tool.name === 'watch_done');
  const doneResult = await done.execute('call-3', { reason: '目标已达成' });
  assert.equal(doneResult.details.watchDone, true);
});

test('没有可见回答的主线轮次也会给下一轮留下提醒', () => {
  const hub = new MainRunHub();
  begin(hub, 'run-empty');
  hub.finishRun('run-empty', { status: 'completed' });
  const journal = hub.getPreviousRunJournal(COURSE, CONVERSATION);
  assert.match(journal, /没有留下可见回答/);
  assert.match(journal, /不要仅凭/);
});
