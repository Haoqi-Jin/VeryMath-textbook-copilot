/**
 * 界面主题色。
 *
 * 只切换强调色（accent）一族，中性底色保持不变：阅读区、纸张白和分隔线都是按
 * 这套中性色配过对比度的，换底色会连带影响 PDF 页面的视觉重心。
 */
export interface ThemeOption {
    id: string;
    label: string;
    /** 主强调色：链接、激活标签、焦点环。对白底对比度均不低于 4.5:1。 */
    accent: string;
    /** 强调色的极浅底：激活标签背景、提示块。 */
    soft: string;
    hover: string;
    border: string;
    /** 文本选中底色，比 soft 稍深一点才看得出来。 */
    selection: string;
}

export const THEMES: ThemeOption[] = [
    { id: 'crimson', label: '绛红', accent: '#a41f35', soft: '#fbf2f3', hover: '#851b2d', border: '#edced4', selection: '#f1d6dc' },
    { id: 'forest', label: '松绿', accent: '#2f6b4f', soft: '#f2f8f5', hover: '#245540', border: '#cfe3d8', selection: '#d5e9de' },
    { id: 'amber', label: '琥珀', accent: '#8f6a06', soft: '#fdf8ec', hover: '#745505', border: '#ecdcb8', selection: '#f3e5c4' },
    { id: 'indigo', label: '靛蓝', accent: '#3a4fa8', soft: '#f4f5fb', hover: '#2e3f8a', border: '#d3d8ee', selection: '#dadeef' },
    { id: 'teal', label: '青碧', accent: '#0f6f77', soft: '#f1f8f8', hover: '#0b5a61', border: '#cbe2e4', selection: '#d2e8ea' },
    { id: 'violet', label: '紫罗兰', accent: '#6b3fa0', soft: '#f7f4fb', hover: '#573284', border: '#ded2ee', selection: '#e2d8f0' },
];

export const DEFAULT_THEME = 'crimson';
const ids = new Set(THEMES.map(theme => theme.id));

export function isThemeId(value: unknown): value is string {
    return typeof value === 'string' && ids.has(value);
}

export function themeById(id: string | undefined): ThemeOption {
    return THEMES.find(theme => theme.id === id) ?? THEMES[0];
}
