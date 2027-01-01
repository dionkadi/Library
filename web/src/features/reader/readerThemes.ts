import type { ReaderSettings } from '../../engine/types';

export interface ReaderThemeStyle {
  label: string;
  bg: string;
  chromeBg: string;
  text: string;
  muted: string;
  border: string;
  panelBg: string;
  panelSurface: string;
  panelBorder: string;
  panelText: string;
  panelMuted: string;
  pillBg: string;
  swatch: string;
  spineShadow: string;
  isDark: boolean;
}

export const THEME_STYLES: Record<ReaderSettings['theme'], ReaderThemeStyle> = {
  light: {
    label: '纯白',
    bg: '#FFFFFF',
    chromeBg: 'rgba(255, 255, 255, 0.92)',
    text: '#1C1917',
    muted: '#78716C',
    border: 'rgba(28, 25, 23, 0.08)',
    panelBg: '#FFFFFF',
    panelSurface: '#F2EDE4',
    panelBorder: 'rgba(28, 25, 23, 0.10)',
    panelText: '#1C1917',
    panelMuted: '#78716C',
    pillBg: '#FFFFFF',
    swatch: '#FFFFFF',
    spineShadow:
      'linear-gradient(90deg, transparent 0%, rgba(28,25,23,0.03) 38%, rgba(28,25,23,0.07) 50%, rgba(28,25,23,0.025) 62%, transparent 100%)',
    isDark: false,
  },
  sepia: {
    label: '纸张',
    bg: '#F5ECD9',
    chromeBg: 'rgba(245, 236, 217, 0.94)',
    text: '#3B2F2F',
    muted: '#7C6A5B',
    border: 'rgba(59, 47, 47, 0.12)',
    panelBg: '#FBF5E8',
    panelSurface: '#EDE0C6',
    panelBorder: 'rgba(59, 47, 47, 0.14)',
    panelText: '#3B2F2F',
    panelMuted: '#7C6A5B',
    pillBg: '#FFFBF2',
    swatch: '#F5ECD9',
    spineShadow:
      'linear-gradient(90deg, transparent 0%, rgba(82,60,36,0.04) 38%, rgba(82,60,36,0.09) 50%, rgba(82,60,36,0.035) 62%, transparent 100%)',
    isDark: false,
  },
  dark: {
    label: '夜读',
    bg: '#1B1F27',
    chromeBg: 'rgba(24, 28, 36, 0.94)',
    text: '#E2E6ED',
    muted: '#94A3B8',
    border: 'rgba(255, 255, 255, 0.09)',
    panelBg: '#181C24',
    panelSurface: '#232A35',
    panelBorder: 'rgba(255, 255, 255, 0.10)',
    panelText: '#E2E6ED',
    panelMuted: '#94A3B8',
    pillBg: '#2F3745',
    swatch: '#1B1F27',
    spineShadow:
      'linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.12) 38%, rgba(0,0,0,0.28) 50%, rgba(0,0,0,0.12) 62%, transparent 100%)',
    isDark: true,
  },
  oled: {
    label: '纯黑',
    bg: '#000000',
    chromeBg: 'rgba(10, 10, 12, 0.94)',
    text: '#E5E7EB',
    muted: '#9CA3AF',
    border: 'rgba(255, 255, 255, 0.12)',
    panelBg: '#0F1115',
    panelSurface: '#171A20',
    panelBorder: 'rgba(255, 255, 255, 0.12)',
    panelText: '#E5E7EB',
    panelMuted: '#9CA3AF',
    pillBg: '#222730',
    swatch: '#000000',
    spineShadow:
      'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.02) 48%, rgba(255,255,255,0.05) 50%, rgba(255,255,255,0.02) 52%, transparent 100%)',
    isDark: true,
  },
};

export function getReaderThemeStyle(theme: ReaderSettings['theme']): ReaderThemeStyle {
  return THEME_STYLES[theme] ?? THEME_STYLES.light;
}

export function getPdfCanvasFilter(theme: ReaderSettings['theme']): string {
  switch (theme) {
    case 'sepia':
      return 'sepia(0.35)';
    case 'dark':
      return 'invert(0.92) hue-rotate(180deg)';
    case 'oled':
      return 'invert(1) hue-rotate(180deg) contrast(1.05)';
    case 'light':
    default:
      return 'none';
  }
}
