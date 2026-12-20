import { useRef, useState } from 'react';
import { ImagePlus, LoaderCircle, X } from 'lucide-react';
import { createPromptImage, PROMPT_IMAGE_LIMIT, PROMPT_IMAGE_TOTAL_LIMIT, promptImageUrl } from '../lib/image-attachments';
import type { PromptImage } from '../lib/types';
import './quiz.css';

export default function QuizAnswerImages({ images, onChange, label = '上传作答图片' }: {
  images: PromptImage[];
  onChange: (images: PromptImage[]) => void;
  label?: string;
}) {
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const room = Math.max(0, PROMPT_IMAGE_LIMIT - images.length);

  async function addFiles(files: File[]) {
    if (!files.length || reading) return;
    setError('');
    if (room <= 0) {
      setError(`每次最多上传 ${PROMPT_IMAGE_LIMIT} 张作答图片，请先移除或提交已有图片。`);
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
      onChange([...images, ...created]);
      if (files.length > picked.length) setError(`每次最多上传 ${PROMPT_IMAGE_LIMIT} 张，已保留前 ${picked.length} 张。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '图片读取失败，请重试。');
    } finally {
      setReading(false);
    }
  }

  return <div className="quiz-answer-images">
    <button type="button" className="text-button quiz-answer-images-add" disabled={reading || room <= 0} onClick={() => input.current?.click()}>
      {reading ? <LoaderCircle className="spin" size={16} /> : <ImagePlus size={16} />}
      {reading ? '正在读取图片…' : room <= 0 ? `已选 ${images.length} 张` : label}
    </button>
    <input ref={input} className="quiz-answer-images-file" type="file" accept="image/jpeg,image/png,image/webp" multiple
      onChange={event => { const files = Array.from(event.target.files || []); event.target.value = ''; void addFiles(files); }} />
    {images.length > 0 && <div className="quiz-answer-images-list" aria-label="已选择的作答图片">
      {images.map((image, index) => <div className="quiz-answer-images-item" key={image.id}>
        <img src={promptImageUrl(image)} alt={`我的作答图片 ${index + 1}`} />
        <button type="button" aria-label={`移除作答图片 ${index + 1}`} title="移除图片" disabled={reading}
          onClick={() => { onChange(images.filter(item => item.id !== image.id)); setError(''); }}><X size={13} /></button>
      </div>)}
    </div>}
    {error && <p className="quiz-answer-images-error" role="alert">{error}</p>}
  </div>;
}
