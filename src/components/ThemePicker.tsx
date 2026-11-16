import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import { THEMES, themeById } from '../lib/theme';
import './theme-picker.css';

/**
 * 顶栏主题色切换。
 *
 * 弹层走 portal + position:fixed，而不是挂在自己下面用 absolute：
 * 顶栏插槽是 overflow-x:auto（放不下时要能横滑），祖级上的任何 overflow
 * 都会把绝对定位的菜单整块裁掉——之前范围选择器就栽在这里。
 */
export default function ThemePicker({ theme, onTheme }: { theme: string; onTheme: (next: string) => void }) {
    const button = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
    const current = themeById(theme);

    // 打开前先按按钮位置算好坐标；顶栏很窄时向右对齐，避免菜单顶出视口。
    useLayoutEffect(() => {
        if (!open || !button.current) { setPosition(null); return; }
        const rect = button.current.getBoundingClientRect();
        const width = 168;
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
        setPosition({ top: rect.bottom + 6, left });
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const close = (event: Event) => {
            const target = event.target as Node;
            if (button.current?.contains(target) || menu.current?.contains(target)) return;
            setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
        // 顶栏可横向滚动，滚动后固定定位的菜单会脱节，直接关掉更稳。
        const onScroll = () => setOpen(false);
        document.addEventListener('pointerdown', close);
        document.addEventListener('keydown', onKey);
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('resize', onScroll);
        return () => {
            document.removeEventListener('pointerdown', close);
            document.removeEventListener('keydown', onKey);
            window.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('resize', onScroll);
        };
    }, [open]);

    const choose = (id: string) => { onTheme(id); setOpen(false); };

    return <>
        <button
            ref={button}
            type="button"
            className={`reader-icon-button theme-trigger${open ? ' is-open' : ''}`}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={`界面配色：${current.label}`}
            title={`界面配色：${current.label}`}
            onClick={() => setOpen(value => !value)}
        >
            <span className="theme-swatch" style={{ background: current.accent }} />
        </button>
        {open && position && createPortal(
            <div
                ref={menu}
                className="theme-menu"
                role="menu"
                aria-label="界面配色"
                style={{ top: position.top, left: position.left }}
            >
                {THEMES.map(theme => (
                    <button
                        key={theme.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={theme.id === current.id}
                        className={`theme-item${theme.id === current.id ? ' is-active' : ''}`}
                        onClick={() => choose(theme.id)}
                    >
                        <span className="theme-dot" style={{ background: theme.accent }} />
                        <span className="theme-label">{theme.label}</span>
                        {theme.id === current.id && <Check size={13} className="theme-check" />}
                    </button>
                ))}
            </div>,
            document.body,
        )}
    </>;
}
