import { describe, it, expect, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { getReaderThemeStyle, getPdfCanvasFilter } from '../readerThemes';
import { ReaderHeader } from '../ReaderHeader';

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

  it('renders high-contrast dark-scheme PDF page jump input in dark theme', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ReaderHeader
            chromeVisible
            theme={getReaderThemeStyle('dark')}
            bookTitle="Dark PDF"
            chapterLabel="第 1 / 20 页"
            bookNotesCount={0}
            bookFormat="pdf"
            settings={{ flow: 'paginated', theme: 'dark', fontSize: 18, lineHeight: 1.75 }}
            settingsOpen={false}
            pdfPage={1}
            pdfPageCount={20}
            onJumpToPage={vi.fn()}
            onToggleToc={vi.fn()}
            onToggleSettings={vi.fn()}
            onToggleNotes={vi.fn()}
            onToggleSearch={vi.fn()}
            onCloseSettings={vi.fn()}
            onUpdateSettings={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="跳转到页码"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });

    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="pdf-page-jump-popover"] input[type="number"]',
    );
    expect(input).not.toBeNull();
    expect(input!.style.colorScheme).toBe('dark');
    expect(input!.style.color).toBe('rgb(248, 250, 252)');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
