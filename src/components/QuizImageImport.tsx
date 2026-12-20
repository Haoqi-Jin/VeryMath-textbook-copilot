import { useRef, useState } from 'react';
import { ImagePlus, LoaderCircle, X } from 'lucide-react';
import { createPromptImage, PROMPT_IMAGE_LIMIT, PROMPT_IMAGE_TOTAL_LIMIT, promptImageUrl } from '../lib/image-attachments';
import type { PromptImage } from '../lib/types';
import './quiz.css';

export default function QuizImageImport({ busy, onImport }: {
  busy: boolean;
  // 返回 true 表示图片已进入课程任务，组件随后清空本次导入内容。
  onImport: (images: PromptImage[], instructions: string) => boolean;
}) {
  const [images, setImages] = useState<PromptImage[]>([]);
  const [instructions, setInstructions] = useState('');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function addFiles(files: File[]) {
    if (!files.length || reading) return;
    setError('');
    const room = PROMPT_IMAGE_LIMIT - images.length;
    if (room <= 0) {
      setError(`每次最多导入 ${PROMPT_IMAGE_LIMIT} 张图片，请先提交或移除已有图片。`);
      return;
    }
    const picked = files.slice(0, room);
    setReading(true);
    try {
      const created = await Promise.all(picked.map(createPromptImage));
      const used = images.reduce((total, image) => total + image.data.length, 0);
      const incoming = created.reduce((total, image) => total + image.data.length, 0);
      if (used + incoming > PROMPT_IMAGE_TOTAL_LIMIT) {
        setError('图片总大小超过限制，请减少图片数量或裁剪后再试。');
        return;
      }
      setImages([...images, ...created]);
      if (files.length > picked.length) setError(`每次最多导入 ${PROMPT_IMAGE_LIMIT} 张，已保留前 ${picked.length} 张。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '图片读取失败，请重试。');
    } finally {
      setReading(false);
    }
  }

  function submit() {
    if (!images.length || busy || reading) return;
    if (!onImport(images, instructions.trim())) {
      setError('现在无法提交图片导入，请等待当前任务结束后再试。');
      return;
    }
    setImages([]);
    setInstructions('');
    setError('');
  }

  return <section className="quiz-import" aria-label="从图片导入练习">
    <div className="quiz-import-bar">
      <div className="quiz-import-copy">
        <strong>从图片导入题目</strong>
        <p>一张图片里有多道题会自动拆成逐题卡片，导入后可一次性填写并批量提交作答。</p>
      </div>
      <button type="button" className="text-button" disabled={busy || reading || images.length >= PROMPT_IMAGE_LIMIT} onClick={() => input.current?.click()}>
        {reading ? <LoaderCircle className="spin" size={16}/> : <ImagePlus size={16}/>}
        {reading ? '正在读取图片…' : images.length >= PROMPT_IMAGE_LIMIT ? `已选 ${images.length} 张` : '选择图片'}
      </button>
      <input ref={input} className="quiz-import-file" type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={event => { const files = Array.from(event.target.files || []); event.target.value = ''; void addFiles(files); }}/>
    </div>
    {error && <p className="quiz-import-error" role="alert">{error}</p>}
    {images.length > 0 && <div className="quiz-import-panel">
      <div className="quiz-import-images" aria-label="待导入图片">
        {images.map((image, index) => <div className="quiz-import-image" key={image.id}>
          <img src={promptImageUrl(image)} alt={`待导入图片 ${index + 1}`}/>
          <button type="button" aria-label={`移除待导入图片 ${index + 1}`} title="移除图片" disabled={reading} onClick={() => { setImages(current => current.filter(item => item.id !== image.id)); setError(''); }}><X size={13}/></button>
        </div>)}
      </div>
      <textarea aria-label="图片导入的补充要求" rows={2} value={instructions} maxLength={1000} placeholder="补充要求（可选）：例如只识别前 5 题、保留题号、按原题给出参考答案…" disabled={reading} onChange={event => setInstructions(event.target.value)}/>
      <div className="quiz-import-actions">
        <button type="button" className="text-button" disabled={reading} onClick={() => { setImages([]); setInstructions(''); setError(''); }}>清空</button>
        <button type="button" className="primary-button" disabled={busy || reading} onClick={submit}><ImagePlus size={16}/>{busy ? '正在处理…' : '识别并生成练习卡片'}</button>
      </div>
    </div>}
  </section>;
}
