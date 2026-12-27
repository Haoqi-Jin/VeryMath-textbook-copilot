// 旁支可以使用的只读主线工具。
// 写文件、执行命令、改资料库和联网工具不在这里注册；旁支只能用这些读取主线可见状态。
import { readFile } from 'node:fs/promises';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { readAndFormatMainContext } from './btw-context.mjs';
import { getCourseReferences, listArtifacts, resolveCourseFile } from './course-store.mjs';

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

export function createBtwTools({ courseId, conversationId, referenceIds = [] }) {
  const mainStatusTool = defineTool({
    name: 'main_status',
    label: '查看主线实况',
    description: '读取主线当前（或上一轮）可见状态：是否在运行、步骤与当前工具、最新进度、最近回答、'
      + '绑定对话的最近消息、待发队列和最近学习资料。回答“主线到哪了 / 它在做什么”前先调用。'
      + '不包含模型隐藏的思考，也不会修改主线。',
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

  return [mainStatusTool, readArtifactTool, readReferenceTool];
}

// 供 pi-agent 判断旁支应加载哪些只读教材工具。
export const BTW_READ_TOOL_NAMES = ['read_textbook_pages', 'search_textbook_pages', 'list_artifacts'];
