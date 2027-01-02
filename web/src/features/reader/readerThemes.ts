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
    label: '素白',
    bg: '#FCFAF6',
    chromeBg: 'rgba(252, 250, 246, 0.93)',
    text: '#201D1A',
    muted: '#736C63',
    border: 'rgba(32, 29, 26, 0.08)',
    panelBg: '#FFFFFF',
    panelSurface: '#F3EFE8',
    panelBorder: 'rgba(32, 29, 26, 0.10)',
    panelText: '#201D1A',
    panelMuted: '#736C63',
    pillBg: '#FFFFFF',
    swatch: '#FCFAF6',
    spineShadow:
      'linear-gradient(90deg, transparent 0%, rgba(32,29,26,0.03) 38%, rgba(32,29,26,0.07) 50%, rgba(32,29,26,0.025) 62%, transparent 100%)',
    isDark: false,
  },
  sepia: {
    label: '纸张',
    bg: '#F4ECD8',
    chromeBg: 'rgba(244, 236, 216, 0.94)',
    text: '#362B22',
    muted: '#766454',
    border: 'rgba(54, 43, 34, 0.12)',
    panelBg: '#FBF5E7',
    panelSurface: '#ECE0C6',
    panelBorder: 'rgba(54, 43, 34, 0.14)',
    panelText: '#362B22',
    panelMuted: '#766454',
    pillBg: '#FFFBF2',
    swatch: '#F4ECD8',
    spineShadow:
      'linear-gradient(90deg, transparent 0%, rgba(82,60,36,0.04) 38%, rgba(82,60,36,0.09) 50%, rgba(82,60,36,0.035) 62%, transparent 100%)',
    isDark: false,
  },
  sage: {
    label: '青瓷',
    bg: '#E7EFE4',
    chromeBg: 'rgba(231, 239, 228, 0.94)',
    text: '#233027',
    muted: '#576B5D',
    border: 'rgba(35, 48, 39, 0.11)',
    panelBg: '#F2F7F0',
    panelSurface: '#DCE7D8',
    panelBorder: 'rgba(35, 48, 39, 0.13)',
    panelText: '#233027',
    panelMuted: '#576B5D',
    pillBg: '#F8FBF7',
    swatch: '#E7EFE4',
    spineShadow:
      'linear-gradient(90deg, transparent 0%, rgba(35,48,39,0.035) 38%, rgba(35,48,39,0.08) 50%, rgba(35,48,39,0.03) 62%, transparent 100%)',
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
    text: '#C9CDD4',
    muted: '#8E95A2',
    border: 'rgba(255, 255, 255, 0.12)',
    panelBg: '#0F1115',
    panelSurface: '#171A20',
    panelBorder: 'rgba(255, 255, 255, 0.12)',
    panelText: '#C9CDD4',
    panelMuted: '#8E95A2',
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
    case 'sage':
      return 'sepia(0.18) hue-rotate(62deg) saturate(0.82)';
    case 'dark':
      return 'invert(0.92) hue-rotate(180deg)';
    case 'oled':
      return 'invert(1) hue-rotate(180deg) contrast(1.05)';
    case 'light':
    default:
      return 'none';
  }
}
