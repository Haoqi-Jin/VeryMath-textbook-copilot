// 旁支模型每轮看到的主线快照。
//
// 主线运行中只读 Hub；主线空闲或上次运行不在本进程时，回落到已保存的对话记录。
// 这里只提供用户可见的进度、最近回答和队列，不读取模型的隐藏思考。
import { getConversation, listArtifacts } from './course-store.mjs';
import { mainRunHub } from './main-run-hub.mjs';

const STATUS_LABELS = {
  idle: '空闲', running: '运行中', pausing: '将在下一步暂停', paused: '已暂停',
  stopping: '正在停止', completed: '上一轮已完成', stopped: '已停止', error: '上一轮出错',
};

function clip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function roleLabel(role) {
  return role === 'assistant' ? '主线助手' : '主线用户';
}

function durationText(startedAt, endedAt) {
  if (!startedAt) return '';
  const seconds = Math.max(0, Math.floor(((endedAt || Date.now()) - startedAt) / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function stepStatusLabel(status) {
  if (status === 'running') return '进行中';
  return '已完成';
}

function formatStepTool(tool) {
  const name = tool.name && tool.name !== tool.label ? ` (${tool.name})` : '';
  const args = tool.summary ? `：${clip(tool.summary, 220)}` : '';
  const result = tool.isError ? '；调用失败' : '';
  const timing = tool.startedAt ? `；${durationText(tool.startedAt, tool.endedAt)}` : '';
  return `${tool.label || tool.name || '工具'}${name}${args}${result}${timing}`;
}

export async function readMainContext(courseId, conversationId) {
  const hub = conversationId
    ? mainRunHub.agentSnapshot(courseId, conversationId)
    : { status: 'idle', active: false, run: null, queue: [], activities: [], otherConversationActive: false };
  let messages = [];
  if (hub.run) {
    messages = [
      ...(hub.run.history || []),
      { role: 'user', content: hub.run.prompt },
      ...(hub.run.reply ? [{ role: 'assistant', content: hub.run.reply }] : []),
    ];
  } else if (conversationId) {
    try {
      const saved = await getConversation(courseId, conversationId);
      messages = (saved.messages || []).filter((item) => item && ['user', 'assistant'].includes(item.role));
    } catch { /* 新对话或尚未保存时保持为空 */ }
  }
  let artifacts = [];
  try {
    artifacts = (await listArtifacts(courseId)).slice(0, 6).map((item) => ({
      id: item.id, title: item.title, kind: item.kind,
    }));
  } catch { /* 资料库读取失败不影响查看主线进度 */ }
  return { ...hub, messages, artifacts };
}

export function formatMainContext(context) {
  const lines = [];
  const status = context.run?.status || context.status || 'idle';
  lines.push(`主线状态：${STATUS_LABELS[status] || status}`);
  if (context.otherConversationActive) {
    lines.push('注意：主线正在另一个对话中运行。你只能查看和控制与旁支绑定的这段对话。');
  }
  if (context.run) {
    const run = context.run;
    lines.push(`当前/上一轮操作：${run.skillId}；${run.contextSummary || '未记录上下文'}`);
    lines.push(`本轮用户要求：${clip(run.prompt, 1200)}`);
    lines.push(`已完成步骤：${run.stepCount}；工具调用：${run.toolCount}${run.currentTool ? `；当前工具：${run.currentTool.label}${run.currentTool.name && run.currentTool.name !== run.currentTool.label ? ` (${run.currentTool.name})` : ''}${run.currentTool.summary ? ` · ${clip(run.currentTool.summary, 180)}` : ''}` : ''}`);
    if (run.steps?.length) {
      lines.push('可见步骤与工具调用（只含调用名、参数摘要和成功/失败，不含隐藏思考或完整工具输出）：');
      for (const step of run.steps.slice(-8)) {
        const stepTiming = step.startedAt ? `，${durationText(step.startedAt, step.endedAt)}` : '';
        lines.push(`第 ${step.index} 步（${stepStatusLabel(step.status)}${stepTiming}）`);
        if (!step.tools?.length) {
          lines.push('  - 本步尚未调用工具');
        } else {
          for (const tool of step.tools) lines.push(`  - ${formatStepTool(tool)}`);
        }
      }
    } else {
      lines.push('可见步骤与工具调用：还没有记录。');
    }
    if (run.progress) lines.push(`最新进度：${clip(run.progress, 300)}`);
    if (run.error) lines.push(`执行错误：${clip(run.error, 500)}`);
    if (run.reply) lines.push(`最新回答（可能尚未完成）：\n${clip(run.reply, 3000)}`);
    else lines.push('最新回答：尚未产生可见正文。');
  } else {
    lines.push('当前没有本进程内的主线运行记录。');
  }
  if (context.queue?.length) {
    lines.push('等待主线处理的消息（按顺序）：');
    context.queue.forEach((item, index) => {
      lines.push(`${index + 1}. [${item.source === 'btw' ? '旁支' : '用户'}] ${clip(item.prompt, 300)}（${item.contextSummary}；id ${item.id}）`);
    });
  } else {
    lines.push('待发队列：空。');
  }
  if (context.queue?.length && context.queueHold) {
    lines.push('待发队列已按住；除非用户明确要求继续队列，否则不会自动发送。');
  }
  if (context.messages?.length) {
    lines.push('最近的主线对话：');
    for (const message of context.messages.slice(-8)) {
      lines.push(`${roleLabel(message.role)}：${clip(message.content, 900)}`);
    }
  }
  if (context.artifacts?.length) {
    lines.push('最近的学习资料：');
    for (const artifact of context.artifacts) {
      lines.push(`- 《${clip(artifact.title, 80)}》（${artifact.kind}，id ${artifact.id}）`);
    }
  }
  if (context.activities?.length) {
    lines.push('最近可见操作：');
    for (const activity of context.activities.slice(-5)) {
      lines.push(`- ${clip(activity.text, 160)}`);
    }
  }
  return lines.join('\n');
}

export async function readAndFormatMainContext(courseId, conversationId) {
  return formatMainContext(await readMainContext(courseId, conversationId));
}
