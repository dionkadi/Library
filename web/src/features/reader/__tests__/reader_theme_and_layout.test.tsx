import { describe, it, expect } from 'vitest';
import { getReaderThemeStyle, getPdfCanvasFilter } from '../readerThemes';

describe('readerThemes', () => {
  it('provides dark surface colors for dark and oled modes', () => {
    expect(getReaderThemeStyle('dark').isDark).toBe(true);
    expect(getReaderThemeStyle('dark').panelBg).not.toBe('#FFFFFF');
    expect(getReaderThemeStyle('oled').panelBg).toBe('#0F1115');
  });

  it('returns night inversion filter for PDF canvas in dark/oled modes', () => {
    expect(getPdfCanvasFilter('light')).toBe('none');
    expect(getPdfCanvasFilter('sepia')).toContain('sepia');
    expect(getPdfCanvasFilter('dark')).toContain('invert(');
    expect(getPdfCanvasFilter('oled')).toContain('invert(');
  });
});
