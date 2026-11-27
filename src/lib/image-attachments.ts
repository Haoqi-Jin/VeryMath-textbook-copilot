import type { PromptImage } from './types';

export const PROMPT_IMAGE_LIMIT = 3;
export const PROMPT_IMAGE_TOTAL_LIMIT = 4 * 1024 * 1024;
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1_000_000;
const MAX_DIMENSION = 1600;

export async function createPromptImage(file: Blob): Promise<PromptImage> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('目前只支持粘贴 JPEG、PNG 或 WebP 图片。');
  }
  if (file.size > MAX_INPUT_BYTES) throw new Error('原始图片超过 20 MiB，请先缩小后再添加。');

  const bitmap = await createImageBitmap(file);
  try {
    let scale = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法处理这张图片，请重试。');

    let output: Blob | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      output = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.78 - attempt * 0.08));
      if (output && output.size <= MAX_OUTPUT_BYTES) break;
      scale *= 0.78;
    }
    if (!output || output.size > MAX_OUTPUT_BYTES) throw new Error('图片压缩后仍过大，请裁剪或缩小后重试。');

    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('图片读取失败。'));
      reader.onerror = () => reject(new Error('图片读取失败。'));
      reader.readAsDataURL(output);
    });
    const separator = dataUrl.indexOf(',');
    return { id: crypto.randomUUID(), mimeType: 'image/jpeg', data: dataUrl.slice(separator + 1) };
  } finally {
    bitmap.close();
  }
}

export function promptImageUrl(image: PromptImage) {
  return `data:${image.mimeType};base64,${image.data}`;
}
