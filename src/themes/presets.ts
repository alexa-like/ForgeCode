import type { ThemePreset } from '../types/ide';

export const BUILTIN_THEME_PRESETS: ThemePreset[] = [
  {
    id: 'codex-slate',
    name: 'Codex Slate',
    isDark: true,
    editorFontSize: 13,
    tokens: {
      canvas: '#0B0D10',
      surface: '#12151B',
      elevated: '#181C24',
      border: '#222730',
      text: '#F1F5F9',
      muted: '#8C96A6',
      accent: '#F8FAFC',
      accentFg: '#0B0D10',
      synKeyword: '#E2E8F0',
      synString: '#86EFAC',
      synFunction: '#93C5FD',
      synComment: '#64748B',
      synType: '#CBD5E1',
    },
  },
  {
    id: 'obsidian-forge',
    name: 'Obsidian Forge',
    isDark: true,
    editorFontSize: 13,
    tokens: {
      canvas: '#0A0B0E',
      surface: '#111318',
      elevated: '#171A21',
      border: '#242936',
      text: '#F1F5F9',
      muted: '#8B95A7',
      accent: '#E5942A',
      accentFg: '#0A0B0E',
      synKeyword: '#F59E0B',
      synString: '#34D399',
      synFunction: '#60A5FA',
      synComment: '#64748B',
      synType: '#FBBF24',
    },
  },
  {
    id: 'nordic-slate',
    name: 'Nordic Slate',
    isDark: true,
    editorFontSize: 13,
    tokens: {
      canvas: '#0F1419',
      surface: '#151B22',
      elevated: '#1C242D',
      border: '#2B3644',
      text: '#E6EDF3',
      muted: '#8B949E',
      accent: '#38BDF8',
      accentFg: '#0B1117',
      synKeyword: '#7DD3FC',
      synString: '#86EFAC',
      synFunction: '#93C5FD',
      synComment: '#6E7681',
      synType: '#FDE68A',
    },
  },
  {
    id: 'graphite-daylight',
    name: 'Graphite Daylight',
    isDark: false,
    editorFontSize: 13,
    tokens: {
      canvas: '#F6F7F9',
      surface: '#FFFFFF',
      elevated: '#ECEFF3',
      border: '#D8DEE6',
      text: '#111827',
      muted: '#5B6472',
      accent: '#B45309',
      accentFg: '#FFFFFF',
      synKeyword: '#B45309',
      synString: '#047857',
      synFunction: '#1D4ED8',
      synComment: '#6B7280',
      synType: '#7C2D12',
    },
  },
  {
    id: 'midnight-moss',
    name: 'Midnight Moss',
    isDark: true,
    editorFontSize: 13,
    tokens: {
      canvas: '#0B0F0D',
      surface: '#121815',
      elevated: '#19221D',
      border: '#27352D',
      text: '#ECFDF5',
      muted: '#87A193',
      accent: '#34D399',
      accentFg: '#062016',
      synKeyword: '#6EE7B7',
      synString: '#FDE047',
      synFunction: '#67E8F9',
      synComment: '#5C7467',
      synType: '#A7F3D0',
    },
  },
];

export function applyThemeToRoot(theme: ThemePreset): void {
  const root = document.documentElement;
  if (theme.isDark) {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }

  const t = theme.tokens;
  root.style.setProperty('--fc-canvas', t.canvas);
  root.style.setProperty('--fc-surface', t.surface);
  root.style.setProperty('--fc-elevated', t.elevated);
  root.style.setProperty('--fc-border', t.border);
  root.style.setProperty('--fc-text', t.text);
  root.style.setProperty('--fc-muted', t.muted);
  root.style.setProperty('--fc-accent', t.accent);
  root.style.setProperty('--fc-accent-fg', t.accentFg);
  root.style.setProperty('--fc-syn-keyword', t.synKeyword);
  root.style.setProperty('--fc-syn-string', t.synString);
  root.style.setProperty('--fc-syn-function', t.synFunction);
  root.style.setProperty('--fc-syn-comment', t.synComment);
  root.style.setProperty('--fc-syn-type', t.synType);
  root.style.setProperty('--fc-editor-font-size', `${theme.editorFontSize}px`);
}
