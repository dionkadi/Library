import type { ReaderSettings } from './types';

const EPUB_THEME_PALETTE: Record<
  ReaderSettings['theme'],
  { bg: string; fg: string; link: string; imgFilter: string }
> = {
  light: { bg: '#ffffff', fg: '#1c1917', link: '#a64b2a', imgFilter: 'none' },
  sepia: { bg: '#f5ecd9', fg: '#3b2f2f', link: '#9a4122', imgFilter: 'sepia(8%)' },
  dark: { bg: '#1b1f27', fg: '#e2e6ed', link: '#e29578', imgFilter: 'brightness(0.88)' },
  oled: { bg: '#000000', fg: '#e5e7eb', link: '#e29578', imgFilter: 'brightness(0.85)' },
};

/** Build the `:root`/body/paragraph CSS injected into EPUB chapter documents. */
export function buildEpubStylesCss(settings: ReaderSettings): string {
  const theme = EPUB_THEME_PALETTE[settings.theme] ?? EPUB_THEME_PALETTE.light;

  const fontFamilyCss =
    settings.fontFamily === 'serif'
      ? 'font-family: "Iowan Old Style", "New York", "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", Georgia, serif !important;'
      : settings.fontFamily === 'sans'
        ? 'font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif !important;'
        : '';

  const textAlign = settings.textAlign === 'left' ? 'left' : 'justify';

  return `
    :root, html {
      --theme-bg-color: ${theme.bg};
      font-size: ${settings.fontSize}px !important;
      line-height: ${settings.lineHeight} !important;
      background: ${theme.bg} !important;
      color: ${theme.fg} !important;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
      ${fontFamilyCss}
    }
    body {
      background: transparent !important;
      color: ${theme.fg} !important;
      letter-spacing: 0.012em;
      hyphens: auto;
      -webkit-hyphens: auto;
      ${fontFamilyCss}
    }
    p {
      line-height: ${settings.lineHeight} !important;
      text-align: ${textAlign};
      hyphens: auto;
      -webkit-hyphens: auto;
      hanging-punctuation: first allow-end;
    }
    h1, h2, h3, h4 {
      line-height: 1.35 !important;
      letter-spacing: -0.01em;
    }
    a:link, a:visited {
      color: ${theme.link} !important;
      text-decoration-thickness: 1px;
      text-underline-offset: 2px;
    }
    img, svg {
      max-width: 100% !important;
      height: auto !important;
      filter: ${theme.imgFilter};
    }
    ::selection {
      background: rgba(166, 75, 42, 0.24);
    }
  `;
}
