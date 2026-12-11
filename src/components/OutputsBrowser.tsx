// 产物资料库：列出课程 outputs 目录里的真实文件。
//
// 与「学习资料」里按 artifacts 渲染的卡片互补：卡片回答"生成了什么"，
// 这里回答"文件夹里到底有什么"，包括模型用工具直接写、没登记进 JSON 的文件。
// 重命名与删除都以文件系统为准，删除是软删除（服务端移到 outputs/.trash）。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BookMarked, Check, FileCode2, FileIcon, FileImage, FileText, FileVideo, FolderOpen, LoaderCircle, Pencil, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react';
import { deleteOutput, listOutputs, listTrash, openOutputInObsidian, organizeOutputs, outputDownloadUrl, renameOutput, restoreOutput, type OutputFile, type TrashFile } from '../lib/storage';

const kindMeta: Record<OutputFile['kind'], { label: string; icon: typeof FileText }> = {
  markdown: { label: '笔记', icon: FileText },
  pdf: { label: 'PDF', icon: FileText },
  image: { label: '图片', icon: FileImage },
  video: { label: '视频', icon: FileVideo },
  data: { label: '数据', icon: FileCode2 },
  source: { label: '源码', icon: FileCode2 },
  other: { label: '文件', icon: FileIcon },
};

const filters: { id: 'all' | OutputFile['kind']; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'markdown', label: '笔记' },
  { id: 'pdf', label: 'PDF' },
  { id: 'image', label: '图片' },
  { id: 'video', label: '视频' },
  { id: 'source', label: '源码' },
];

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function splitPath(path: string): { folder: string; base: string } {
  const index = path.lastIndexOf('/');
  return index < 0 ? { folder: '', base: path } : { folder: path.slice(0, index), base: path.slice(index + 1) };
}

export default function OutputsBrowser({ courseId }: { courseId: string }) {
  const [files, setFiles] = useState<OutputFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [filter, setFilter] = useState<'all' | OutputFile['kind']>('all');
  const [editing, setEditing] = useState('');
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState('');
  const [trash, setTrash] = useState<TrashFile[]>([]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const [result, trashResult] = await Promise.all([listOutputs(courseId, signal), listTrash(courseId, signal).catch(() => ({ files: [] }))]);
      setFiles(result.files);
      setTrash(trashResult.files);
      setError('');
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : '读取产物目录失败。');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [courseId]);

  useEffect(() => {
    const abort = new AbortController();
    setEditing('');
    void refresh(abort.signal);
    return () => abort.abort();
  }, [refresh]);

  const visible = useMemo(
    () => (filter === 'all' ? files : files.filter(file => file.kind === filter)),
    [files, filter],
  );

  // 一键整理：图片跟着笔记进同一个文件夹，课件中间文件收进 .build/。
  async function organize() {
    setPending('organize'); setError(''); setNote('');
    try {
      const report = await organizeOutputs(courseId);
      setNote(report.moved
        ? `已整理 ${report.moved} 个文件：笔记 ${report.notes} 组、课件 ${report.slides} 组、视频 ${report.videos} 组。`
        : '产物已经是整理好的结构，没有需要移动的文件。');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '整理产物失败。');
    } finally { setPending(''); }
  }

  // 一键进 Obsidian：Vault 里已有同名笔记就只打开，不重复存一份。
  async function openInObsidian(file: OutputFile) {
    setPending(file.path); setError(''); setNote('');
    try {
      const result = await openOutputInObsidian(courseId, file.path);
      if (result.opened) setNote(result.message);
      else setError(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开 Obsidian 失败。');
    } finally { setPending(''); }
  }

  async function restore(file: TrashFile) {
    setPending(file.trashPath); setError(''); setNote('');
    try {
      const result = await restoreOutput(courseId, file.trashPath);
      setNote(`已恢复到 ${result.path}。`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复失败。');
    } finally { setPending(''); }
  }

  async function remove(file: OutputFile) {
    if (!window.confirm(`删除「${file.name}」？文件会移到 outputs/.trash，可以手动找回。`)) return;
    setPending(file.path); setError(''); setNote('');
    try {
      await deleteOutput(courseId, file.path);
      setNote(`已删除 ${file.name}（已移入 outputs/.trash）。`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败。');
    } finally { setPending(''); }
  }

  async function commitRename(file: OutputFile) {
    const name = draft.trim();
    if (!name || name === file.name) { setEditing(''); return; }
    const { folder } = splitPath(file.path);
    const next = folder ? `${folder}/${name}` : name;
    setPending(file.path); setError(''); setNote('');
    try {
      const result = await renameOutput(courseId, file.path, next);
      setNote(`已重命名为 ${result.to}。`);
      setEditing('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名失败。');
    } finally { setPending(''); }
  }

  return <details className="outputs-browser">
    <summary>
      <FolderOpen size={16}/>产物文件<span>{files.length ? `${files.length} 个文件` : '空'}</span>
      <button type="button" className="text-button" aria-label="整理产物目录" disabled={pending === 'organize'} onClick={event => { event.preventDefault(); void organize(); }}>
        {pending === 'organize' ? <LoaderCircle size={14} className="spin"/> : <FolderOpen size={14}/>}整理
      </button>
      <button type="button" className="text-button" aria-label="刷新产物列表" onClick={event => { event.preventDefault(); void refresh(); }}>
        <RefreshCw size={14} className={loading ? 'spin' : ''}/>
      </button>
    </summary>
    <p className="outputs-hint">这里列出课程 <code>outputs/</code> 目录里的全部文件，包括直接写盘的产物。笔记行的书本图标就是「在 Obsidian 中打开」：会把 Markdown 送进 Vault 并让 Obsidian 打开它（Vault 里已有同名笔记时直接打开那一份）。删除会移到 <code>outputs/.trash</code>，可以一键恢复。</p>
    <div className="outputs-filters">
      {filters.map(item => <button key={item.id} type="button" className={filter === item.id ? 'active' : ''} onClick={() => setFilter(item.id)}>{item.label}</button>)}
    </div>
    {error && <p className="outputs-feedback error" role="alert">{error}</p>}
    {note && <p className="outputs-feedback" role="status">{note}</p>}
    {loading && !files.length ? <p className="outputs-empty"><LoaderCircle size={16} className="spin"/>正在读取…</p>
      : visible.length ? <ul className="outputs-list">
        {visible.map(file => {
          const meta = kindMeta[file.kind];
          const ItemIcon = meta.icon;
          const isEditing = editing === file.path;
          return <li key={file.path}>
            <ItemIcon size={18} aria-hidden="true"/>
            <span className="outputs-name">
              {isEditing ? <input
                autoFocus
                value={draft}
                onChange={event => setDraft(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') void commitRename(file);
                  if (event.key === 'Escape') setEditing('');
                }}
                aria-label="新文件名"
              /> : <a href={outputDownloadUrl(courseId, file.path)} target="_blank" rel="noreferrer">{file.name}</a>}
              <small>{meta.label} · {formatSize(file.size)} · {file.folder}</small>
            </span>
            {isEditing ? <>
              <button type="button" className="text-button" aria-label="确认重命名" disabled={pending === file.path} onClick={() => void commitRename(file)}>
                {pending === file.path ? <LoaderCircle size={14} className="spin"/> : <Check size={14}/>}
              </button>
              <button type="button" className="text-button" aria-label="取消重命名" onClick={() => setEditing('')}><X size={14}/></button>
            </> : <>              {file.kind === 'markdown' && <button type="button" className="text-button" title="在 Obsidian 中打开" aria-label={`在 Obsidian 中打开 ${file.name}`} disabled={pending === file.path} onClick={() => void openInObsidian(file)}>
                {pending === file.path ? <LoaderCircle size={14} className="spin"/> : <BookMarked size={14}/>}
              </button>}              <button type="button" className="text-button" aria-label={`重命名 ${file.name}`} onClick={() => { setEditing(file.path); setDraft(file.name); }}>
                <Pencil size={14}/>
              </button>
              <button type="button" className="text-button" aria-label={`删除 ${file.name}`} disabled={pending === file.path} onClick={() => void remove(file)}>
                {pending === file.path ? <LoaderCircle size={14} className="spin"/> : <Trash2 size={14}/>}
              </button>
            </>}
          </li>;
        })}
      </ul> : <p className="outputs-empty">还没有产物文件。生成的第一份资料会出现在这里。</p>}
    {trash.length ? <details className="outputs-trash">
      <summary>最近删除<span>{trash.length} 个文件</span></summary>
      <ul className="outputs-list">
        {trash.map(file => <li key={file.trashPath}>
          <Trash2 size={16} aria-hidden="true"/>
          <span className="outputs-name">
            <span>{file.originalPath}</span>
            <small>{formatSize(file.size)} · 删除于 {file.deletedAt.replace('T', ' ').slice(0, 19)}</small>
          </span>
          <button type="button" className="text-button" aria-label={`恢复 ${file.originalPath}`} disabled={pending === file.trashPath} onClick={() => void restore(file)}>
            {pending === file.trashPath ? <LoaderCircle size={14} className="spin"/> : <RotateCcw size={14}/>}
          </button>
        </li>)}
      </ul>
    </details> : null}
  </details>;
}
