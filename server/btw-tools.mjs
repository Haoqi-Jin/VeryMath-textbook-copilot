// 旁支可以使用的窄工具：读取主线可见状态，以及在用户明确要求时控制主线。
// 写文件、执行命令、改资料库和联网工具不在这里注册。
import { readFile } from 'node:fs/promises';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { readAndFormatMainContext } from './btw-context.mjs';
import { getCourseReferences, listArtifacts, resolveCourseFile } from './course-store.mjs';
import { mainRunHub } from './main-run-hub.mjs';

function textResult(text, details = {}) {
  return { content: [{ type: 'text', text }], details };
}

function errorResult(prefix, error) {
  return {
    content: [{ type: 'text', text: `${prefix}：${error instanceof Error ? error.message : String(error)}` }],
    details: { error: error instanceof Error ? error.message : String(error) },
    isError: true,
  };
}

export function createBtwTools({ courseId, conversationId, referenceIds = [], availableSkillIds = [], fallbackRequest = null, watchMode = false, maxQueueAdds = Infinity }) {
  let queueAddCount = 0;
  const mainStatusTool = defineTool({
    name: 'main_status',
    label: '查看主线实况',
    description: '读取主线当前（或上一轮）可见状态：是否在运行、每一步的步骤耗时、真实工具名、参数摘要、'
      + '成功/失败、当前工具、最新进度、最近回答、绑定对话的最近消息、待发队列和最近学习资料。'
      + '回答“主线到哪了 / 它在做什么”前先调用。不包含模型隐藏的思考，也不会修改主线。',
    parameters: Type.Object({}),
    execute: async () => {
      try {
        const context = await readAndFormatMainContext(courseId, conversationId);
        return textResult(context, { courseId, conversationId });
      } catch (error) {
        return errorResult('读取主线实况失败', error);
      }
    },
  });

  const readArtifactTool = defineTool({
    name: 'read_artifact',
    label: '读取学习资料',
    description: '读取当前课程“学习资料”里某一份已保存资料的正文或 JSON 摘要。'
      + '先用 list_artifacts 找到资料 id；只读，不会修改资料。内容过长时会截断。',
    parameters: Type.Object({
      id: Type.String({ description: '学习资料的 id，由 list_artifacts 返回' }),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const all = await listArtifacts(courseId);
        const item = all.find((entry) => entry.id === params.id);
        if (!item) return errorResult('读取学习资料失败', new Error('未找到这份资料，可能已改名或删除；请用 list_artifacts 重新核对。'));
        const file = await resolveCourseFile(courseId, item.path);
        const artifact = JSON.parse(await readFile(file, 'utf8'));
        let body;
        if (artifact.kind === 'markdown' && typeof artifact.content === 'string') {
          body = artifact.content;
        } else {
          body = JSON.stringify(artifact, null, 2);
        }
        const clipped = body.length > 8000 ? `${body.slice(0, 8000)}\n…（已截断）` : body;
        return textResult(`《${artifact.title}》（${artifact.kind}，id ${artifact.id}）\n${clipped}`,
          { id: artifact.id, kind: artifact.kind, title: artifact.title });
      } catch (error) {
        return errorResult('读取学习资料失败', error);
      }
    },
  });

  const readReferenceTool = defineTool({
    name: 'read_reference',
    label: '读取辅助资料',
    description: '读取旁支当前选中的辅助资料正文。先用 list_artifacts 无法看到辅助资料，'
      + '直接从本轮已附带的 referenceIds 选择 id。可以按关键词查片段，或读取指定页/幻灯片/段落的正文。'
      + '只读，不能读取未选中的资料。',
    parameters: Type.Object({
      id: Type.String({ description: '辅助资料的 id（本轮旁支已选中的资料）' }),
      query: Type.Optional(Type.String({ description: '在资料正文中查找的关键词或短语' })),
      page: Type.Optional(Type.Number({ description: '要读取的页、幻灯片或段落序号（从 1 开始）' })),
    }),
    execute: async (_toolCallId, params) => {
      try {
        if (!referenceIds.includes(params.id)) {
          return errorResult('读取辅助资料失败', new Error('这份资料不在本轮旁支选择的资料范围内；如需使用，请先在小窗里添加该资料。'));
        }
        const references = await getCourseReferences(courseId, [params.id]);
        const item = references.find((entry) => entry.id === params.id);
        if (!item) return errorResult('读取辅助资料失败', new Error('没有找到这份辅助资料，可能已被删除。'));
        if (!item.textPath) return errorResult('读取辅助资料失败', new Error('这份资料尚未提取正文，请等主线完成提取后再读。'));
        const index = JSON.parse(await readFile(item.textPath, 'utf8'));
        const pages = Array.isArray(index.pages) ? index.pages : [];
        if (!pages.length) return errorResult('读取辅助资料失败', new Error('这份资料没有可读的正文。'));
        const labelOf = (entry) => entry.page ? `第 ${entry.page} 页` : entry.slide ? `幻灯片 ${entry.slide}` : `第 ${entry.paragraph} 段`;
        let selected = pages;
        if (params.page !== undefined) {
          selected = pages.filter((entry) => entry.page === params.page || entry.slide === params.page || entry.paragraph === params.page);
        }
        if (params.query?.trim()) {
          const terms = params.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
          selected = (selected.length ? selected : pages)
            .map((entry) => {
              const text = String(entry.text || '');
              const lower = text.toLowerCase();
              const score = terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
              return { entry, score, text };
            })
            .filter((hit) => hit.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 6)
            .map((hit) => {
              const text = hit.text;
              const lower = text.toLowerCase();
              let at = lower.indexOf(terms[0]);
              if (at < 0) at = 0;
              const from = Math.max(0, at - 220);
              return { ...hit.entry, text: `${from > 0 ? '…' : ''}${text.slice(from, from + 900)}` };
            });
        }
        if (!selected.length) return textResult(`《${item.title}》中没有找到匹配内容。`, { id: item.id, title: item.title });
        const body = selected.slice(0, 8).map((entry) => `【${labelOf(entry)}】\n${String(entry.text || '').slice(0, 1800)}`).join('\n\n');
        return textResult(`《${item.title}》${params.query ? `中检索“${params.query}”` : ''}：\n${body}`, { id: item.id, title: item.title, pages: selected.length });
      } catch (error) {
        return errorResult('读取辅助资料失败', error);
      }
    },
  });

  const skillHint = availableSkillIds.length ? `可选 skillId：${availableSkillIds.join('、')}；不传则沿用主线当前操作。` : '不传 skillId 则沿用主线当前操作。';

  const queueAddTool = defineTool({
    name: 'main_queue_add',
    label: '排入主线队列',
    description: '把一条新消息排入主线的待发送队列。主线正在运行时，当前任务结束或停止后会自动按顺序发送；'
      + '主线空闲时，排入后会立即请求主窗口开始处理（出错后暂停的队列也会被唤醒）。'
      + '只有用户明确要求你安排下一步，或用户同意你的建议时才调用；不要自行排入。'
      + '每条消息会保留主线的范围、页码、选文和资料上下文；旁支排入的消息不带图片。'
      + `如果用户要求产出课件、题目等主线工具任务，可选择对应的 skillId。${skillHint}`,
    parameters: Type.Object({
      prompt: Type.String({ description: '要排入主线的完整消息，写成用户会对主线说的话' }),
      skillId: Type.Optional(Type.String({ description: '可选：主线要执行的操作 id；不传沿用当前操作' })),
    }),
    execute: async (_toolCallId, params) => {
      try {
        if (queueAddCount >= maxQueueAdds) {
          return errorResult('已达到自动接力预算', new Error(`本轮最多排入 ${maxQueueAdds} 条消息，请先向用户说明并结束本轮检查。`));
        }
        const before = mainRunHub.snapshot(courseId, conversationId);
        const wasActive = ['running', 'pausing', 'paused', 'stopping'].includes(before.status);
        const template = mainRunHub.getQueueRequestTemplate(courseId, conversationId, fallbackRequest);
        const skillId = params.skillId?.trim();
        if (skillId && !availableSkillIds.includes(skillId)) {
          return errorResult('排入主线失败', new Error(`主线当前不能使用操作 ${skillId}。${skillHint}`));
        }
        const request = { ...template, ...(skillId ? { skillId } : {}) };
        const item = mainRunHub.addQueueItem({
          courseId, conversationId, actor: 'btw',
          item: { prompt: params.prompt, request },
        });
        queueAddCount += 1;
        let snapshot = mainRunHub.snapshot(courseId, conversationId);
        let startNote = '等主线当前任务结束或停止后会自动按顺序处理。';
        if (!wasActive && !snapshot.otherConversationActive) {
          try {
            mainRunHub.requestContinue(courseId, conversationId, 'btw');
            startNote = '主线已空闲，已请求主窗口立即开始处理。';
          } catch {
            // 消息已排入；竞态下另一个对话恰好开始运行，不应把已成功的排队报成失败。
            startNote = '已排入；主线当前正在另一个对话中运行，等它结束后可在主窗口点“继续队列”。';
          }
          snapshot = mainRunHub.snapshot(courseId, conversationId);
        } else if (!wasActive && snapshot.otherConversationActive) {
          startNote = '主线正在另一个对话中运行，等它结束后可在主窗口点“继续队列”。';
        }
        const index = snapshot.queue.findIndex(entry => entry.id === item.id);
        return textResult(`已排入主线队列${index >= 0 ? `，排在第 ${index + 1} 位` : ''}：“${item.prompt.slice(0, 80)}”。${startNote}`,
          { id: item.id, index: index >= 0 ? index : undefined, source: 'btw', contextSummary: item.contextSummary });
      } catch (error) {
        return errorResult('排入主线失败', error);
      }
    },
  });

  const queueEditTool = defineTool({
    name: 'main_queue_edit',
    label: '修改旁支排队消息',
    description: '修改一条由旁支自己排入主线的待发送消息。不能修改用户自己排入的消息；'
      + '用户明确要求你改写自己排入的消息时才调用。需要 id，可从 main_status 的队列列表或 main_queue_add 的结果中获得。',
    parameters: Type.Object({
      id: Type.String({ description: '待发送消息的 id' }),
      prompt: Type.String({ description: '修改后的完整消息' }),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const item = mainRunHub.updateQueueItem({ courseId, conversationId, id: params.id, prompt: params.prompt, actor: 'btw' });
        return textResult(`已修改旁支排入的消息，现为：“${item.prompt.slice(0, 100)}”。`, { id: item.id });
      } catch (error) {
        return errorResult('修改队列失败', error);
      }
    },
  });

  const queueRemoveTool = defineTool({
    name: 'main_queue_remove',
    label: '撤回旁支排队消息',
    description: '撤回一条由旁支自己排入主线的待发送消息。不能删除用户自己排入的消息。需要 id；用户明确要求撤回时才调用。',
    parameters: Type.Object({
      id: Type.String({ description: '要撤回的待发送消息 id' }),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const item = mainRunHub.removeQueueItem({ courseId, conversationId, id: params.id, actor: 'btw' });
        return textResult(`已撤回旁支排入的消息：“${item.prompt.slice(0, 100)}”。`, { id: item.id });
      } catch (error) {
        return errorResult('撤回队列消息失败', error);
      }
    },
  });

  const queueMoveTool = defineTool({
    name: 'main_queue_move',
    label: '调整主线队列顺序',
    description: '调整一条待发送消息在主线队列中的位置。只有用户明确要求你重排（例如“把旁支那条移到最前面”）时才调用；'
      + '不得因为自己觉得更合适就移动队列。可以移动用户或旁支排入的项，但不改内容。',
    parameters: Type.Object({
      id: Type.String({ description: '待发送消息的 id' }),
      position: Type.Number({ description: '新的位置，从 1 开始（1 表示最前面）' }),
    }),
    execute: async (_toolCallId, params) => {
      try {
        const toIndex = Math.max(0, Math.floor(Number(params.position)) - 1);
        const item = mainRunHub.moveQueueItem({ courseId, conversationId, id: params.id, toIndex, actor: 'btw' });
        return textResult(`已把“${item.prompt.slice(0, 80)}”调整到第 ${toIndex + 1} 位。`, { id: item.id, position: toIndex + 1 });
      } catch (error) {
        return errorResult('调整队列顺序失败', error);
      }
    },
  });

  const pauseTool = defineTool({
    name: 'main_pause',
    label: '暂停主线',
    description: '请求主线在当前助手步骤结束后暂停。不会打断正在进行的模型输出或工具调用；'
      + '只有用户明确要求暂停时才调用。暂停到安全点前会显示“将在下一步开始前暂停”。',
    parameters: Type.Object({}),
    execute: async () => {
      try {
        mainRunHub.requestPause(courseId, conversationId, 'btw');
        const status = mainRunHub.snapshot(courseId, conversationId).status;
        return textResult('已请求暂停主线；当前步骤结束后会停在安全点。', { status });
      } catch (error) {
        return errorResult('暂停主线失败', error);
      }
    },
  });

  const resumeTool = defineTool({
    name: 'main_resume',
    label: '继续主线',
    description: '让暂停中的主线从同一个会话继续执行。只有用户明确要求继续时才调用；主线没有暂停时不要调用。',
    parameters: Type.Object({}),
    execute: async () => {
      try {
        mainRunHub.resume(courseId, conversationId, 'btw');
        return textResult('已让主线继续执行。', { status: 'running' });
      } catch (error) {
        return errorResult('继续主线失败', error);
      }
    },
  });

  const continueQueueTool = defineTool({
    name: 'main_continue_queue',
    label: '继续主线队列',
    description: '让主线开始处理当前待发送队列，并解除“队列已暂停”的状态。'
      + '主线空闲时立即开始；主线正在运行时，当前任务结束或停止后继续。只有用户明确要求继续/发送队列时才调用；'
      + '主线正在运行且没有暂停时不要调用。',
    parameters: Type.Object({}),
    execute: async () => {
      try {
        const before = mainRunHub.snapshot(courseId, conversationId);
        if (!before.queue.length) {
          return errorResult('继续主线队列失败', new Error('待发送队列为空。'));
        }
        mainRunHub.requestContinue(courseId, conversationId, 'btw');
        const after = mainRunHub.snapshot(courseId, conversationId);
        const active = ['running', 'pausing', 'paused', 'stopping'].includes(after.status);
        return textResult(active
          ? '已解除队列暂停；主线当前任务结束或停止后会自动继续处理队列。'
          : '已请求继续；主窗口会立即开始处理队首消息。',
          { status: after.status, queue: after.queue.length });
      } catch (error) {
        return errorResult('继续主线队列失败', error);
      }
    },
  });

  const stopTool = defineTool({
    name: 'main_stop',
    label: '停止主线',
    description: '立即中止当前主线任务。这会中断正在进行的模型输出或工具调用；停止后，待发送队列会自动继续。'
      + '只有用户明确说“停止主线”或明确同意停止时才调用；用户只是询问是否应该停止、或问会发生什么时，不要执行。'
      + '如果用户想同时停住后续队列，改用 main_stop_all。',
    parameters: Type.Object({}),
    execute: async () => {
      try {
        const snapshot = mainRunHub.snapshot(courseId, conversationId);
        mainRunHub.stop(courseId, conversationId, 'btw');
        return textResult(snapshot.queue.length
          ? '已立即停止当前主线；未发送的队列会在停止后自动开始处理。'
          : '已立即停止主线。', { status: 'stopping' });
      } catch (error) {
        return errorResult('停止主线失败', error);
      }
    },
  });

  const stopAllTool = defineTool({
    name: 'main_stop_all',
    label: '停止全部并按住队列',
    description: '立即中止当前主线任务，同时把待发送队列按住，停止后不会自动继续。'
      + '只有用户明确说“停止全部”“全部停下来，队列也别继续了”时才调用；'
      + '如果用户只想停当前任务、后续队列继续，用 main_stop，不要用这个。',
    parameters: Type.Object({}),
    execute: async () => {
      try {
        mainRunHub.stopAll(courseId, conversationId, 'btw');
        return textResult('已立即停止当前主线，并把待发送队列按住；需要时可在主窗口或旁支点“继续队列”。', { queueHold: true });
      } catch (error) {
        return errorResult('停止全部失败', error);
      }
    },
  });

  const watchDoneTool = defineTool({
    name: 'watch_done',
    label: '结束盯梢',
    description: '自动接力检查专用：目标已经由主线完成，或下一步需要用户决定时调用，结束这段盯梢。'
      + '调用时简要写明原因；不要用它代替用户没有同意的其他控制。',
    parameters: Type.Object({
      reason: Type.String({ description: '为什么结束盯梢，例如“目标已达成”或“需要用户确认范围”' }),
    }),
    execute: async (_toolCallId, params) => textResult(`已请求结束盯梢：${String(params.reason || '').slice(0, 300)}`, { watchDone: true }),
  });

  if (watchMode) {
    return [mainStatusTool, readArtifactTool, readReferenceTool, queueAddTool, watchDoneTool];
  }
  return [mainStatusTool, readArtifactTool, readReferenceTool, queueAddTool, queueEditTool, queueRemoveTool, queueMoveTool, pauseTool, resumeTool, continueQueueTool, stopTool, stopAllTool];
}

// 供 pi-agent 判断旁支应加载哪些只读教材工具。
export const BTW_READ_TOOL_NAMES = ['read_textbook_pages', 'search_textbook_pages', 'list_artifacts'];
