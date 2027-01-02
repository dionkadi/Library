import type { ReaderSettings } from './types';

const EPUB_THEME_PALETTE: Record<
  ReaderSettings['theme'],
  {
    bg: string;
    fg: string;
    muted: string;
    link: string;
    quoteBorder: string;
    codeBg: string;
    rule: string;
    imgFilter: string;
  }
> = {
  light: {
    bg: '#fcfaf6',
    fg: '#201d1a',
    muted: '#6f6960',
    link: '#a64b2a',
    quoteBorder: 'rgba(166, 75, 42, 0.32)',
    codeBg: 'rgba(32, 29, 26, 0.055)',
    rule: 'rgba(32, 29, 26, 0.14)',
    imgFilter: 'none',
  },
  sepia: {
    bg: '#f4ecd8',
    fg: '#362b22',
    muted: '#746352',
    link: '#964021',
    quoteBorder: 'rgba(150, 64, 33, 0.34)',
    codeBg: 'rgba(54, 43, 34, 0.065)',
    rule: 'rgba(54, 43, 34, 0.16)',
    imgFilter: 'sepia(8%)',
  },
  sage: {
    bg: '#e7efe4',
    fg: '#233027',
    muted: '#576b5d',
    link: '#2e6f56',
    quoteBorder: 'rgba(46, 111, 86, 0.34)',
    codeBg: 'rgba(35, 48, 39, 0.065)',
    rule: 'rgba(35, 48, 39, 0.15)',
    imgFilter: 'none',
  },
  dark: {
    bg: '#1b1f27',
    fg: '#e2e6ed',
    muted: '#94a3b8',
    link: '#e29578',
    quoteBorder: 'rgba(226, 149, 120, 0.38)',
    codeBg: 'rgba(255, 255, 255, 0.07)',
    rule: 'rgba(255, 255, 255, 0.14)',
    imgFilter: 'brightness(0.88)',
  },
  oled: {
    bg: '#000000',
    fg: '#c9cdd4',
    muted: '#8e95a2',
    link: '#e29578',
    quoteBorder: 'rgba(226, 149, 120, 0.36)',
    codeBg: 'rgba(255, 255, 255, 0.08)',
    rule: 'rgba(255, 255, 255, 0.15)',
    imgFilter: 'brightness(0.84)',
  },
};

export const EPUB_FONT_STACKS = {
  serif:
    '"Iowan Old Style", "New York", Georgia, "Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC", "Songti SC", "STSong", "Hiragino Mincho ProN", serif',
  kai: '"Iowan Old Style", Georgia, "LXGW WenKai", "Kaiti SC", "STKaiti", "BiauKai", "AR PL UKai CN", "KaiTi", "Songti SC", serif',
  sans: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
} as const;

const LETTER_SPACING_MAP: Record<NonNullable<ReaderSettings['letterSpacing']>, string> = {
  tight: '0.008em',
  normal: '0.028em',
  wide: '0.055em',
};

const PARAGRAPH_GAP_MAP: Record<NonNullable<ReaderSettings['paragraphSpacing']>, string> = {
  compact: '0.52em',
  comfortable: '0.88em',
  relaxed: '1.28em',
};

/** Build the `:root`/body/paragraph CSS injected into EPUB chapter documents. */
export function buildEpubStylesCss(settings: ReaderSettings): string {
  const theme = EPUB_THEME_PALETTE[settings.theme] ?? EPUB_THEME_PALETTE.light;

  const fontFamilyCss =
    settings.fontFamily === 'serif'
      ? `font-family: ${EPUB_FONT_STACKS.serif} !important;`
      : settings.fontFamily === 'kai'
        ? `font-family: ${EPUB_FONT_STACKS.kai} !important;`
        : settings.fontFamily === 'sans'
          ? `font-family: ${EPUB_FONT_STACKS.sans} !important;`
          : '';

  const textAlign = settings.textAlign === 'left' ? 'left' : 'justify';
  const letterSpacing = LETTER_SPACING_MAP[settings.letterSpacing ?? 'normal'];
  const paragraphGap = PARAGRAPH_GAP_MAP[settings.paragraphSpacing ?? 'comfortable'];
  const lockHorizontalTouch =
    settings.flow !== 'scrolled' && (settings.pageAnimation ?? 'flip') !== 'slide';

  return `
    :root, html {
      --theme-bg-color: ${theme.bg};
      font-size: ${settings.fontSize}px !important;
      line-height: ${settings.lineHeight} !important;
      background: ${theme.bg} !important;
      color: ${theme.fg} !important;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      text-rendering: optimizeLegibility;
      font-kerning: normal;
      font-feature-settings: "kern" 1, "liga" 1;
      overscroll-behavior-x: none;
      ${lockHorizontalTouch ? 'touch-action: pan-y pinch-zoom;' : ''}
      ${fontFamilyCss}
    }
    body {
      background: transparent !important;
      color: ${theme.fg} !important;
      letter-spacing: ${letterSpacing};
      word-break: normal;
      overflow-wrap: break-word;
      hyphens: auto;
      -webkit-hyphens: auto;
      overscroll-behavior-x: none;
      ${lockHorizontalTouch ? 'touch-action: pan-y pinch-zoom;' : ''}
      ${fontFamilyCss}
    }
    p {
      line-height: ${settings.lineHeight} !important;
      text-align: ${textAlign};
      ${textAlign === 'justify' ? 'text-justify: inter-ideograph;' : ''}
      margin-top: 0 !important;
      margin-bottom: ${paragraphGap} !important;
      hyphens: auto;
      -webkit-hyphens: auto;
      hanging-punctuation: first allow-end;
      text-wrap: pretty;
      orphans: 2;
      widows: 2;
    }
    li {
      line-height: ${settings.lineHeight} !important;
      margin-bottom: 0.4em;
      text-wrap: pretty;
    }
    h1, h2, h3, h4, h5, h6 {
      color: ${theme.fg} !important;
      line-height: 1.38 !important;
      letter-spacing: 0.015em;
      font-weight: 600;
      text-wrap: balance;
      break-after: avoid;
      page-break-after: avoid;
    }
    h1 {
      font-size: 1.48em !important;
      margin-top: 0.55em !important;
      margin-bottom: 1.15em !important;
    }
    h2 {
      font-size: 1.26em !important;
      margin-top: 1.35em !important;
      margin-bottom: 0.72em !important;
    }
    h3, h4 {
      font-size: 1.1em !important;
      margin-top: 1.15em !important;
      margin-bottom: 0.55em !important;
    }
    blockquote {
      margin: 1.1em 0 !important;
      padding: 0.15em 0 0.15em 1.05em !important;
      border-left: 2.5px solid ${theme.quoteBorder} !important;
      color: ${theme.muted} !important;
      line-height: ${settings.lineHeight} !important;
      text-align: start !important;
      text-wrap: pretty;
    }
    blockquote p {
      text-align: start !important;
      text-justify: auto !important;
    }
    blockquote p:last-child {
      margin-bottom: 0 !important;
    }
    hr {
      width: 28%;
      margin: 1.8em auto !important;
      border: 0 !important;
      border-top: 1px solid ${theme.rule} !important;
    }
    figcaption {
      color: ${theme.muted} !important;
      font-size: 0.85em !important;
      line-height: 1.5 !important;
      text-align: center;
      margin-top: 0.5em;
    }
    code, pre {
      background: ${theme.codeBg} !important;
      border-radius: 4px;
    }
    code {
      padding: 0.1em 0.32em;
      font-size: 0.9em;
    }
    pre {
      padding: 0.85em 1em;
      overflow-x: auto;
      line-height: 1.55 !important;
    }
    table, td, th {
      font-variant-numeric: tabular-nums;
      border-color: ${theme.rule} !important;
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
