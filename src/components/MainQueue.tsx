import { useState } from 'react';
import { ArrowDown, ArrowUp, Check, Clock3, ListOrdered, Pencil, Play, Square, Trash2, X } from 'lucide-react';
import type { MainRunQueueItem, MainRunStatus } from '../lib/main-run';

interface Props {
  items: MainRunQueueItem[];
  status: MainRunStatus;
  held?: boolean;
  busy: boolean;
  onLoadPrompt: (id: string) => Promise<string>;
  onEdit: (id: string, prompt: string) => Promise<boolean>;
  onRemove: (id: string) => void;
  onMove: (id: string, toIndex: number) => void;
  onContinue: () => void;
  onStopAll?: () => void;
}

const ACTIVE_STATUSES: MainRunStatus[] = ['running', 'pausing', 'paused', 'stopping'];

// 主线输入框上方的待发送队列。只管理本次运行顺序，不在这里展示主干进度。
export default function MainQueue({ items, status, held = false, busy, onLoadPrompt, onEdit, onRemove, onMove, onContinue, onStopAll }: Props) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const active = ACTIVE_STATUSES.includes(status);
  if (!items.length) return null;

  async function startEditing(id: string) {
    setError('');
    setLoadingId(id);
    try {
      const full = await onLoadPrompt(id);
      setEditingId(id);
      setDraft(full);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取这条待发送消息失败。');
    } finally {
      setLoadingId(null);
    }
  }

  async function save() {
    if (!editingId) return;
    const next = draft.trim();
    if (!next) { setError('待发送消息不能为空。'); return; }
    const ok = await onEdit(editingId, next);
    if (ok) { setEditingId(null); setError(''); }
  }

  function remove(item: MainRunQueueItem) {
    if (!window.confirm(`确定删除这条待发送消息吗？\n\n${item.prompt.slice(0, 120)}`)) return;
    onRemove(item.id);
  }

  return <section className="main-queue" aria-label="待发送队列">
    <div className="main-queue-head">
      <span className="main-queue-title"><ListOrdered size={14} />待发送 <b>{items.length}</b></span>
      <span className="main-queue-hint">
        {held ? '队列已暂停，点“继续队列”开始处理'
          : status === 'paused' ? '主线已暂停，恢复后继续处理'
            : status === 'pausing' ? '已请求暂停；当前步骤结束后停住，恢复后继续处理'
              : status === 'stopping' ? '正在停止；队列会在停止后自动继续'
                : active ? '当前任务结束或停止后自动发送' : '主线不在运行中，点“继续队列”开始'}
      </span>
      {(!active || held) && <button type="button" className="main-queue-continue" disabled={busy} onClick={onContinue}><Play size={12} />{busy ? '处理中…' : '继续队列'}</button>}
      {active && !held && onStopAll && <button type="button" className="main-queue-stop-all" disabled={busy} onClick={() => { if (window.confirm('确定停止当前主线，并按住后续待发送队列吗？\n\n当前步骤会被打断；停止后不会自动继续队列。')) onStopAll(); }} title="停止当前主线并按住队列，停止后不会自动继续"><Square size={12} />停止全部</button>}
    </div>
    {error && <div className="main-queue-error">{error}</div>}
    <ol className="main-queue-list">
      {items.map((item, index) => <li key={item.id} className={`main-queue-item${editingId === item.id ? ' is-editing' : ''}`}>
        <div className="main-queue-meta">
          <span className={`queue-source is-${item.source}`}>{item.source === 'btw' ? '旁支' : '我'}</span>
          <span className="main-queue-order">#{index + 1}</span>
          <span className="main-queue-context" title={item.contextSummary}>{item.contextSummary}</span>
          {item.edited && <span className="main-queue-edited">已修改</span>}
          {item.promptLength > 600 && <span className="main-queue-edited" title="这里显示前 600 字；点修改可编辑全文">长消息</span>}
          <time className="main-queue-time"><Clock3 size={11} />{new Date(item.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time>
        </div>
        {editingId === item.id
          ? <div className="main-queue-editor">
            <textarea value={draft} onChange={event => setDraft(event.target.value)} rows={4} aria-label="修改待发送消息" />
            <div className="main-queue-editor-actions">
              <button type="button" className="primary" disabled={busy} onClick={() => void save()}><Check size={12} />保存</button>
              <button type="button" disabled={busy} onClick={() => { setEditingId(null); setError(''); }}><X size={12} />取消</button>
            </div>
          </div>
          : <p className="main-queue-prompt">{item.prompt}{item.promptLength > 600 ? '…' : ''}</p>}
        {editingId !== item.id && <div className="main-queue-actions">
          <button type="button" disabled={busy || loadingId === item.id} onClick={() => void startEditing(item.id)} title="修改消息内容"><Pencil size={12} />{loadingId === item.id ? '读取中…' : '修改'}</button>
          <button type="button" disabled={busy || index === 0} onClick={() => onMove(item.id, index - 1)} title="上移一位"><ArrowUp size={12} /></button>
          <button type="button" disabled={busy || index === items.length - 1} onClick={() => onMove(item.id, index + 1)} title="下移一位"><ArrowDown size={12} /></button>
          <button type="button" className="is-danger" disabled={busy} onClick={() => remove(item)} title="删除这条待发送消息"><Trash2 size={12} />删除</button>
        </div>}
      </li>)}
    </ol>
  </section>;
}
