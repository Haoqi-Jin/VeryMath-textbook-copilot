import { useEffect, useRef, useState } from 'react';

/**
 * 顶栏插槽：教材工具栏与 Copilot 头部通过 portal 挂进这一行。
 *
 * 顶栏是整窗宽的单行，控件多时必然放不下。只用 overflow:hidden 会把右侧控件整个裁掉，
 * 用户既看不见也点不到（例如阅读器的「适合宽度」）。这里让插槽在需要时横向滚动，
 * 并在左右仍有内容时显示渐变提示，配合滚轮即可左右滑动。
 */
export default function HeaderSlot({ id, className }: { id: string; className?: string }) {
    const slot = useRef<HTMLDivElement>(null);
    const [edges, setEdges] = useState({ left: false, right: false });

    useEffect(() => {
        const element = slot.current;
        if (!element) return;
        const measure = () => {
            const scrollable = element.scrollWidth - element.clientWidth > 1;
            setEdges({
                left: scrollable && element.scrollLeft > 1,
                right: scrollable && element.scrollLeft + element.clientWidth < element.scrollWidth - 1,
            });
        };
        measure();
        const resize = new ResizeObserver(measure);
        resize.observe(element);
        // portal 内容是稍后才挂进来的，只能靠监听子节点变化来重新量宽。
        const mutations = new MutationObserver(measure);
        mutations.observe(element, { childList: true, subtree: true, characterData: true });
        element.addEventListener('scroll', measure, { passive: true });
        return () => {
            resize.disconnect();
            mutations.disconnect();
            element.removeEventListener('scroll', measure);
        };
    }, []);

    useEffect(() => {
        const element = slot.current;
        if (!element) return;
        // React 的 wheel 监听是 passive 的，用原生监听才能拦下默认行为把纵向滚动转成横滑。
        const wheel = (event: WheelEvent) => {
            if (element.scrollWidth - element.clientWidth <= 1) return;
            if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
            event.preventDefault();
            element.scrollLeft += event.deltaY;
        };
        element.addEventListener('wheel', wheel, { passive: false });
        return () => element.removeEventListener('wheel', wheel);
    }, []);

    const classes = ['header-slot', edges.left && 'overflow-left', edges.right && 'overflow-right', className]
        .filter(Boolean).join(' ');
    return <div id={id} ref={slot} className={classes} />;
}
