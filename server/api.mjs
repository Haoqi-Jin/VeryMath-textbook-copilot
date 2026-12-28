import { createReadStream } from 'node:fs';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { transcribeImageFile, visionApiKey } from './reference-text.mjs';
import { codingAgent, getAgentStatus, getSkillAvailability, configureAgent, listModels, probeObsidianStatus } from './agent.mjs';
export { disposeAgent } from './agent.mjs';
import { createAccessMiddleware } from './access.mjs';
import { handleCourseApi } from './course-api.mjs';
import { createGeneratedArtifactSaver, getCoursePaths, outputUrl } from './course-store.mjs';
import { pageRangeError } from '../shared/page-range.mjs';
import { slideTemplates } from './slide-templates.mjs';
import { mainRunHub } from './main-run-hub.mjs';

const pdfAssetsRoot = fileURLToPath(new URL('../node_modules/pdfjs-dist/', import.meta.url));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let failed = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (failed) return;
      if (size > limit) {
        failed = true;
        chunks.length = 0;
        reject(new HttpError(413, '请求内容太长，请减少输入文字或对话历史。'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, '请求内容不是有效的 JSON。'));
      }
    });
    req.on('aborted', () => reject(new HttpError(400, '请求已中断。')));
    req.on('error', reject);
  });
}

function checkRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || typeof request.skillId !== 'string' || !request.book
    || !['id', 'title', 'filename'].every((key) => typeof request.book[key] === 'string')
    || !Number.isInteger(request.page) || request.page < 1
    || !['page', 'section', 'chapter', 'selection', 'range', 'book', 'none'].includes(request.scope)
    || (request.knowledgeGraphDetail !== undefined && !['overview', 'detailed'].includes(request.knowledgeGraphDetail))
    || !['selectedText', 'pageText', 'prompt'].every((key) => typeof request[key] === 'string')
    || !Array.isArray(request.history)
    || !request.history.every((item) => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')) {
    throw new HttpError(400, '缺少教材、页码、操作范围或问题内容，请刷新页面后重试。');
  }
  if (request.images !== undefined) {
    if (!Array.isArray(request.images) || request.images.length > 3) throw new HttpError(400, '每轮最多附加 3 张图片。');
    let totalCharacters = 0;
    for (const image of request.images) {
      if (!image || typeof image !== 'object' || !['image/jpeg', 'image/png', 'image/webp'].includes(image.mimeType)
        || typeof image.data !== 'string' || image.data.length === 0 || image.data.length > 1_500_000
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)) {
        throw new HttpError(400, '图片格式无效或尺寸过大，请重新粘贴较小的图片。');
      }
      totalCharacters += image.data.length;
    }
    if (totalCharacters > 4 * 1024 * 1024) throw new HttpError(413, '图片总大小超过限制，请减少图片数量或缩小图片。');
  }
  if (request.scope === 'range') {
    const error = pageRangeError(request.pageRange);
    if (error) throw new HttpError(400, error);
    if (request.page !== request.pageRange.start) throw new HttpError(400, '请求页码应为指定范围的起始页。');
  } else if (request.pageRange !== undefined) throw new HttpError(400, '页码范围只能用于“指定页码”操作。');
  if (request.thinkingLevel !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(request.thinkingLevel)) {
    throw new HttpError(400, '思考强度只能选关闭、极低、低、中、高、超高或最高。');
  }
  if (request.branch !== undefined && typeof request.branch !== 'boolean') {
    throw new HttpError(400, '旁支对话标记无效。');
  }
  if (request.watch !== undefined) {
    const watch = request.watch;
    if (!request.branch || !watch || typeof watch !== 'object' || Array.isArray(watch)
      || typeof watch.goal !== 'string' || !watch.goal.trim() || watch.goal.length > 1000
      || !Number.isInteger(watch.round) || watch.round < 1
      || !Number.isInteger(watch.maxRounds) || watch.maxRounds < 1 || watch.maxRounds > 10
      || watch.round > watch.maxRounds
      || !Number.isInteger(watch.maxQueueAdds) || watch.maxQueueAdds < 1 || watch.maxQueueAdds > 3) {
      throw new HttpError(400, '自动接力参数无效，请重新开启盯梢。');
    }
  }
  if (request.conversationId !== undefined && (typeof request.conversationId !== 'string' || !request.conversationId.trim() || request.conversationId.length > 200)) {
    throw new HttpError(400, '对话标识不正确，请刷新页面后重试。');
  }
  if (!request.branch && !request.conversationId) {
    throw new HttpError(400, '缺少当前对话标识，请刷新页面后重试。');
  }
  if (request.scope === 'selection' && !request.selectedText.trim()) throw new HttpError(400, '请先选中文字，或改用指定页码。');
  if (request.templateId !== undefined && !slideTemplates.some(template => template.id === request.templateId)) {
    throw new HttpError(400, '请选择白底深蓝、米白宋体或蓝色标题栏模板。');
  }
  if (request.referenceIds !== undefined && (!Array.isArray(request.referenceIds) || request.referenceIds.length > 50
    || request.referenceIds.some(id => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)))) {
    throw new HttpError(400, '请选择当前课程的辅助资料，每次最多 50 份。');
  }
}

async function writeEvent(res, event, signal) {
  signal.throwIfAborted();
  if (!res.write(`${JSON.stringify(event)}\n`)) {
    await once(res, 'drain', { signal });
  }
}

async function runAgent(req, res, request, skills) {
  const paths = await getCoursePaths(request.book.id);
  if (request.scope === 'range') {
    const error = pageRangeError(request.pageRange, paths.totalPages);
    if (error) throw new HttpError(400, error);
  }
  let saveGeneratedArtifact;
  const controller = new AbortController();
  const stop = () => {
    if (!res.writableFinished) controller.abort();
  };
  const runId = request.branch ? null : randomUUID();
  let endType;
  let endError = '';
  let finished = false;
  const finish = (status, error = '') => {
    if (!runId || finished) return;
    finished = true;
    mainRunHub.finishRun(runId, { status, error });
  };
  if (req.aborted || res.destroyed) return;
  // 先登记再开始流式响应：如果主线已忙碌，这里会抛 409，让接口按 JSON 错误返回。
  if (runId) {
    mainRunHub.beginRun({ courseId: request.book.id, conversationId: request.conversationId, runId, request, controller });
  }
  // 下一轮主线带上前几轮的工具/结果摘录，避免“继续”时只剩零星可见文字。
  const previousRunJournal = runId ? mainRunHub.getPreviousRunJournal(request.book.id, request.conversationId) : '';
  try {
    req.on('aborted', stop);
    res.on('close', stop);
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const initialProgress = request.scope === 'range'
      ? `正在准备教材 PDF 第 ${request.pageRange.start}–${request.pageRange.end} 页的任务…` : '正在准备课程资料…';
    if (runId) mainRunHub.noteProgress(runId, initialProgress);
    await writeEvent(res, { type: 'progress', message: initialProgress }, controller.signal);
    if (!request.branch) saveGeneratedArtifact = await createGeneratedArtifactSaver(request.book.id, request);
    controller.signal.throwIfAborted();
    for await (const rawEvent of codingAgent(request, {
      signal: controller.signal, ...paths, skills,
      ...(runId ? { runId } : {}),
      previousRunJournal,
      ...(saveGeneratedArtifact?.knowledgeGraphContext || {}),
      outputUrl: (filename) => outputUrl(request.book.id, filename),
    })) {
      let event = rawEvent;
      if (!event || !['progress', 'text', 'thinking', 'artifact', 'action', 'done', 'error'].includes(event.type)) {
        throw new Error('Coding Agent 返回了无法识别的内容。');
      }
      if (event.type === 'done') {
        endType = 'done';
        // 先落完成状态，再发最后的 done；主窗口收到流结束后就能立刻认领队列。
        finish('completed');
        break;
      }
      controller.signal.throwIfAborted();
      if (event.type === 'artifact' && saveGeneratedArtifact) {
        event = { ...event, artifact: await saveGeneratedArtifact(event.artifact) };
        if (runId) mainRunHub.addArtifact(runId, event.artifact);
      }
      if (runId && event.type === 'progress') mainRunHub.noteProgress(runId, event.message);
      if (runId && event.type === 'text') mainRunHub.appendReply(runId, event.content);
      if (event.type === 'error') {
        endType = 'error';
        endError = event.message || 'Coding Agent 执行失败。';
        finish('error', endError);
      }
      await writeEvent(res, event, controller.signal);
      if (event.type === 'error') break;
    }
    if (endType === 'done' && !controller.signal.aborted) {
      await writeEvent(res, { type: 'done' }, controller.signal);
    } else if (!endType && !controller.signal.aborted) {
      const message = 'Coding Agent 已结束，但没有返回完成信息，请检查接入函数。';
      finish('error', message);
      await writeEvent(res, { type: 'error', message }, controller.signal);
    }
  } catch (error) {
    if (!controller.signal.aborted && !res.destroyed) {
      const reason = error instanceof Error ? error.message : '请稍后重试。';
      finish('error', reason);
      res.write(`${JSON.stringify({ type: 'error', message: `Coding Agent 执行失败：${reason}` })}\n`);
    }
  } finally {
    if (controller.signal.aborted && !finished) {
      finish('stopped');
      if (!res.destroyed && !res.writableEnded) {
        try { res.write(`${JSON.stringify({ type: 'stopped', message: request.branch ? '旁支回答已停止。' : '主线已停止。' })}\n`); } catch { /* 连接已断开时无需再写 */ }
      }
    } else if (!finished) finish(endType === 'error' ? 'error' : endType === 'done' ? 'completed' : 'error', endError);
    saveGeneratedArtifact?.dispose();
    req.off('aborted', stop);
    res.off('close', stop);
    if (!res.destroyed) res.end();
  }
}

function mainRunBinding(req) {
  const search = new URL(req.url || '/', 'http://localhost').searchParams;
  const courseId = search.get('courseId') || '';
  const conversationId = search.get('conversationId') || '';
  if (!courseId || !conversationId) throw new HttpError(400, '缺少教材或对话标识。');
  return { courseId, conversationId };
}

function mainRunBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || typeof body.courseId !== 'string' || !body.courseId || typeof body.conversationId !== 'string' || !body.conversationId) {
    throw new HttpError(400, '缺少教材或对话标识。');
  }
  return { courseId: body.courseId, conversationId: body.conversationId };
}

async function readJsonBody(req, limit = 1024 * 1024) {
  if (req.method !== 'POST') throw new HttpError(405, '此地址只支持 POST。');
  if (!req.headers['content-type']?.includes('application/json')) throw new HttpError(415, '请以 JSON 格式发送请求。');
  return readBody(req, limit);
}

// 主线实况用 SSE 只推送“完整快照 + 递增 sequence”，不镜像模型正文的每个 token。
async function serveMainRunStream(req, res) {
  if (req.method !== 'GET') throw new HttpError(405, '主真实况只支持 GET。');
  const { courseId, conversationId } = mainRunBinding(req);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  res.write('retry: 2000\n\n');
  const send = (snapshot) => {
    if (res.destroyed || res.writableEnded) return;
    try { res.write(`data: ${JSON.stringify(snapshot)}\n\n`); } catch { /* 连接断开时由 close 清理 */ }
  };
  const unsubscribe = mainRunHub.subscribe(courseId, conversationId, send);
  send(mainRunHub.snapshot(courseId, conversationId));
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
  }, 15000);
  heartbeat.unref?.();
  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
}

async function servePdfAsset(req, res, directory, encodedFilename) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '此地址仅支持 GET 或 HEAD。');
  let filename;
  try {
    filename = decodeURIComponent(encodedFilename);
  } catch {
    throw new HttpError(400, '资源地址格式不正确。');
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(filename) || filename === '.' || filename === '..') {
    throw new HttpError(404, '没有找到 PDF 阅读资源。');
  }
  let filePath;
  let info;
  try {
    const directoryPath = await realpath(resolve(pdfAssetsRoot, directory));
    filePath = await realpath(resolve(directoryPath, filename));
    if (!filePath.startsWith(`${directoryPath}${sep}`)) throw new HttpError(404, '没有找到 PDF 阅读资源。');
    info = await stat(filePath);
    if (!info.isFile()) throw new HttpError(404, '没有找到 PDF 阅读资源。');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new HttpError(404, '没有找到 PDF 阅读资源，请检查依赖是否已安装。');
    throw error;
  }
  const mimeTypes = {
    '.wasm': 'application/wasm', '.js': 'text/javascript; charset=utf-8',
    '.ttf': 'font/ttf', '.otf': 'font/otf',
  };
  res.writeHead(200, {
    'Content-Type': mimeTypes[extname(filename)] || 'application/octet-stream',
    'Content-Length': info.size, 'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return void res.end();
  const stream = createReadStream(filePath);
  res.on('close', () => stream.destroy());
  stream.on('error', (error) => res.destroy(error));
  stream.pipe(res);
}

async function handleApi(req, res, next) {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (!pathname.startsWith('/api/')) return next();
  if (await handleCourseApi(req, res)) return;

  if (pathname === '/api/skills') {
    if (req.method !== 'GET') throw new HttpError(405, '此地址仅支持 GET。');
    return sendJson(res, 200, getSkillAvailability(await getAgentStatus()));
  }
  if (pathname === '/api/agent/status') {
    if (req.method !== 'GET') throw new HttpError(405, '此地址仅支持 GET。');
    return sendJson(res, 200, await getAgentStatus(true));
  }
  if (pathname === '/api/agent/configure') {
    if (req.method !== 'POST') throw new HttpError(405, '此地址仅支持 POST。');
    if (!req.headers['content-type']?.includes('application/json')) throw new HttpError(415, '请以 JSON 格式发送请求。');
    return sendJson(res, 200, await configureAgent(await readBody(req)));
  }
  if (pathname === '/api/agent/obsidian') {
    if (req.method !== 'POST') throw new HttpError(405, '此地址仅支持 POST。');
    return sendJson(res, 200, await probeObsidianStatus());
  }
  if (pathname === '/api/agent/models') {
    if (req.method !== 'GET') throw new HttpError(405, '此地址仅支持 GET。');
    const providerId = new URL(req.url || '/', 'http://localhost').searchParams.get('provider') || '';
    return sendJson(res, 200, await listModels(providerId));
  }
  if (pathname === '/api/main-run/stream') return serveMainRunStream(req, res);
  if (pathname === '/api/main-run/status') {
    if (req.method !== 'GET') throw new HttpError(405, '主真实况只支持 GET。');
    const { courseId, conversationId } = mainRunBinding(req);
    return sendJson(res, 200, mainRunHub.snapshot(courseId, conversationId));
  }
  if (pathname === '/api/main-run/queue/item') {
    if (req.method !== 'GET') throw new HttpError(405, '待发消息查询只支持 GET。');
    const { courseId, conversationId } = mainRunBinding(req);
    const id = new URL(req.url || '/', 'http://localhost').searchParams.get('id') || '';
    const item = mainRunHub.getQueueItem(courseId, conversationId, id);
    return sendJson(res, 200, { id: item.id, source: item.source, prompt: item.prompt, contextSummary: item.contextSummary, edited: Boolean(item.edited) });
  }
  if (pathname === '/api/main-run/control') {
    const body = await readJsonBody(req);
    const { courseId, conversationId } = mainRunBody(body);
    if (!['pause', 'resume', 'stop', 'stop-all', 'continue-queue'].includes(body.action)) throw new HttpError(400, '未知的主线控制命令。');
    const actor = body.actor === 'btw' ? 'btw' : 'user';
    if (body.action === 'pause') mainRunHub.requestPause(courseId, conversationId, actor);
    else if (body.action === 'resume') mainRunHub.resume(courseId, conversationId, actor);
    else if (body.action === 'continue-queue') mainRunHub.requestContinue(courseId, conversationId, actor);
    else if (body.action === 'stop-all') mainRunHub.stopAll(courseId, conversationId, actor);
    else mainRunHub.stop(courseId, conversationId, actor);
    return sendJson(res, 200, mainRunHub.snapshot(courseId, conversationId));
  }
  if (pathname === '/api/main-run/queue/add') {
    const body = await readJsonBody(req, 6 * 1024 * 1024);
    const { courseId, conversationId } = mainRunBody(body);
    const item = body.item;
    if (!item || typeof item !== 'object' || Array.isArray(item) || !item.request || typeof item.request !== 'object' || Array.isArray(item.request)) {
      throw new HttpError(400, '待发消息缺少内容或上下文。');
    }
    if (item.request.branch) throw new HttpError(400, '旁支对话不能直接排入主线队列。');
    const prompt = String(item.prompt ?? item.request.prompt ?? '').trim();
    if (!prompt) throw new HttpError(400, '待发消息不能为空。');
    const { branch: _branch, ...requestRest } = item.request;
    const request = { ...requestRest, prompt, conversationId, history: [] };
    checkRequest(request);
    if (request.book.id !== courseId) throw new HttpError(400, '待发消息的教材与当前课程不一致。');
    const status = mainRunHub.snapshot(courseId, conversationId).status;
    if (!['running', 'pausing', 'paused'].includes(status)) {
      throw new HttpError(409, '主线当前没有运行中的任务，不能排入待发送队列。');
    }
    mainRunHub.addQueueItem({
      courseId, conversationId, actor: body.source === 'btw' ? 'btw' : 'user',
      item: { prompt, request },
    });
    return sendJson(res, 200, mainRunHub.snapshot(courseId, conversationId));
  }
  if (pathname === '/api/main-run/queue/edit') {
    const body = await readJsonBody(req);
    const { courseId, conversationId } = mainRunBody(body);
    mainRunHub.updateQueueItem({ courseId, conversationId, id: String(body.id || ''), prompt: body.prompt, actor: 'user' });
    return sendJson(res, 200, mainRunHub.snapshot(courseId, conversationId));
  }
  if (pathname === '/api/main-run/queue/remove') {
    const body = await readJsonBody(req);
    const { courseId, conversationId } = mainRunBody(body);
    mainRunHub.removeQueueItem({ courseId, conversationId, id: String(body.id || ''), actor: 'user' });
    return sendJson(res, 200, mainRunHub.snapshot(courseId, conversationId));
  }
  if (pathname === '/api/main-run/queue/move') {
    const body = await readJsonBody(req);
    const { courseId, conversationId } = mainRunBody(body);
    if (!Number.isInteger(body.toIndex)) throw new HttpError(400, '请指定要移动到的新位置。');
    mainRunHub.moveQueueItem({ courseId, conversationId, id: String(body.id || ''), toIndex: body.toIndex, actor: 'user' });
    return sendJson(res, 200, mainRunHub.snapshot(courseId, conversationId));
  }
  if (pathname === '/api/main-run/queue/claim') {
    const body = await readJsonBody(req);
    const { courseId, conversationId } = mainRunBody(body);
    return sendJson(res, 200, { item: mainRunHub.claimNextQueueItem({ courseId, conversationId }) });
  }
  const assetMatch = /^\/api\/pdf-assets\/(cmaps|standard_fonts|wasm)\/([^/]+)$/.exec(pathname);
  if (assetMatch) return servePdfAsset(req, res, assetMatch[1], assetMatch[2]);
  if (pathname === '/api/ocr') {
    if (req.method !== 'POST') throw new HttpError(405, '识别文字请使用 POST。');
    if (!req.headers['content-type']?.includes('application/json')) throw new HttpError(415, '请以 JSON 格式发送请求。');
    const body = await readBody(req, 6 * 1024 * 1024);
    const image = body?.image;
    if (!image || typeof image !== 'object' || !['image/jpeg', 'image/png', 'image/webp'].includes(image.mimeType)
      || typeof image.data !== 'string' || !image.data || image.data.length > 1_500_000
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)) {
      throw new HttpError(400, '图片格式无效或尺寸过大。');
    }
    const temporary = await mkdtemp(join(tmpdir(), 'course-ocr-'));
    try {
      const extension = image.mimeType === 'image/png' ? 'png' : image.mimeType === 'image/webp' ? 'webp' : 'jpg';
      const file = join(temporary, `image.${extension}`);
      await writeFile(file, Buffer.from(image.data, 'base64'));
      const result = await transcribeImageFile({ imagePath: file, apiKey: await visionApiKey() });
      return sendJson(res, 200, { text: result.text, source: result.source, notes: result.notes });
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  if (pathname === '/api/agent/run') {
    if (req.method !== 'POST') throw new HttpError(405, '运行 Coding Agent 请使用 POST。');
    if (!req.headers['content-type']?.includes('application/json')) throw new HttpError(415, '请以 JSON 格式发送请求。');
    const request = await readBody(req, 6 * 1024 * 1024);
    checkRequest(request);
    const status = await getAgentStatus();
    const skill = getSkillAvailability(status).find((item) => item.id === request.skillId);
    if (!skill) throw new HttpError(404, '没有找到这个课程操作。');
    if (!status.connected) return sendJson(res, 503, { error: status.message });
    if (!skill.available) return sendJson(res, 501, { error: `“${skill.title}”的 Skill 尚未配置，请打开工作区设置，填写真实 SKILL.md 路径。` });
    if (req.aborted || res.destroyed) return;
    return runAgent(req, res, request, status.skills.filter((item) => item.configured).map(({ configured, ...item }) => item));
  }
  throw new HttpError(404, '没有找到这个接口。');
}

// Vite 开发服务与 Node 正式服务共用这一份接口。
// 访问校验放在最外层：所有 /api/* 与页面导航都要先过令牌与来源检查。
export function createApiMiddleware() {
  const guard = createAccessMiddleware();
  return (req, res, next = () => sendJson(res, 404, { error: '没有找到这个地址。' })) => {
    guard(req, res, () => {
      void handleApi(req, res, next).catch((error) => {
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          return;
        }
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : error.code === 'ENOENT' ? 404 : 500;
        const message = error.status ? error.message : status === 404 ? '课程文件不存在，请检查个人课程目录。' : '服务暂时无法处理请求，请查看服务端输出。';
        if (status === 500) console.error(error);
        sendJson(res, status, { error: message });
      });
    });
  };
}
