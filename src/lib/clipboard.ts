// 复制文本：优先用异步剪贴板接口，失败时退回隐藏 textarea + execCommand。
// Electron 的 sandbox 窗口里 navigator.clipboard 偶尔会因为窗口未聚焦而拒绝，
// 单靠它会让「复制代码」直接显示失败；execCommand 那条路在同样环境下是可靠的。
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 继续走退路 */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.left = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    const selection = document.getSelection();
    const saved = selection?.rangeCount ? selection.getRangeAt(0) : null;
    area.select();
    area.setSelectionRange(0, area.value.length);
    const copied = document.execCommand('copy');
    area.remove();
    if (selection && saved) { selection.removeAllRanges(); selection.addRange(saved); }
    return copied;
  } catch {
    return false;
  }
}

// 复制失败时把目标代码整体选中，用户按 Ctrl+C 即可，不必自己拖选。
export function selectText(container: Element | null | undefined) {
  const target = container?.querySelector('code') || container;
  if (!target) return false;
  const range = document.createRange();
  range.selectNodeContents(target);
  const selection = document.getSelection();
  if (!selection) return false;
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}
