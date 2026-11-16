import { useEffect, useState } from 'react';

/**
 * 把内容渲染到顶栏预留的槽位里（App 头部渲染 <div id={id} />）。
 *
 * 存在的意义：教材工具栏和 Copilot 头部各自依赖面板内部状态，
 * 但视觉上要并进同一条顶栏。用 portal 可以不动状态归属。
 *
 * 返回 null 表示槽位还没挂载（首帧），调用方回退到原位渲染。
 */
export function useHeaderSlot(id: string): HTMLElement | null {
    const [element, setElement] = useState<HTMLElement | null>(null);
    useEffect(() => {
        setElement(document.getElementById(id));
    }, [id]);
    return element;
}

/**
 * 窄屏时不再往顶栏塞，避免两套控件挤在同一行。
 * 阈值取自实测：低于 1220px 时阅读器工具条与 Copilot 头部合计已放不下，
 * 并进一行只能靠横滑才能点到「适合宽度」，不如退回各自一行。
 */
export function useWideHeader(minWidth = 1220): boolean {
    const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.innerWidth >= minWidth);
    useEffect(() => {
        const query = window.matchMedia(`(min-width: ${minWidth}px)`);
        const sync = () => setWide(query.matches);
        sync();
        query.addEventListener('change', sync);
        return () => query.removeEventListener('change', sync);
    }, [minWidth]);
    return wide;
}
