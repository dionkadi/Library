import { localDateKey } from './notesUtils';

export interface ExportableNote {
  quote_text: string;
  note_markdown: string;
  color?: string;
  updated_at: number;
}

export interface BookNotesExport {
  bookTitle: string;
  authors: string[];
  notes: ExportableNote[];
}

/** UTC ISO date (`YYYY-MM-DD`) for deterministic exports across timezones. */
export function formatIsoDateUtc(timestamp: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return '未知日期';
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '未知日期';
  return date.toISOString().slice(0, 10);
}

function formatQuoteBlock(quote: string): string {
  const lines = quote.replace(/\r\n?/g, '\n').split('\n');
  return lines.map((line) => (line.length > 0 ? `> ${line}` : '>')).join('\n');
}

function formatNoteBlock(note: ExportableNote): string {
  const parts: string[] = [`## ${formatIsoDateUtc(note.updated_at)}`];
  if (note.quote_text && note.quote_text.length > 0) {
    parts.push(formatQuoteBlock(note.quote_text));
  }
  const body = note.note_markdown.trim();
  if (body) parts.push(body);
  return parts.join('\n\n');
}

/**
 * Format a single book's highlights & notes as clean Obsidian-friendly Markdown.
 * Notes are ordered newest-first so the export mirrors the Notes page time flow.
 */
export function formatBookNotesMarkdown(
  bookTitle: string,
  authors: string[],
  notes: ExportableNote[],
): string {
  const headerLines: string[] = [`# ${bookTitle || '未命名书籍'}`];
  if (authors.length > 0) {
    headerLines.push(`作者：${authors.join('、')}`);
  }
  if (notes.length === 0) {
    headerLines.push('_暂无划线或笔记。_');
    return `${headerLines.join('\n\n')}\n`;
  }
  const sorted = [...notes].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  const header = headerLines.join('\n\n');
  const blocks = sorted.map(formatNoteBlock).join('\n\n---\n\n');
  return `${header}\n\n${blocks}\n`;
}

/** Format multiple books into one Markdown document, separated by horizontal rules. */
export function formatAllNotesMarkdown(books: BookNotesExport[]): string {
  if (books.length === 0) {
    return '# 读书笔记\n\n_暂无划线或笔记。_\n';
  }
  const sections = books.map((book) =>
    formatBookNotesMarkdown(book.bookTitle, book.authors, book.notes).trimEnd(),
  );
  return `${sections.join('\n\n---\n\n')}\n`;
}

/** Remove characters that are unsafe in cross-platform filenames. */
export function sanitizeFilenamePart(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80)
    .trim();
  return cleaned || '未命名';
}

export function buildNotesExportFilename(
  bookTitle: string | null | undefined,
  now: Date = new Date(),
): string {
  const trimmed = bookTitle?.trim();
  if (trimmed) return `《${sanitizeFilenamePart(trimmed)}》笔记.md`;
  return `读书笔记-${localDateKey(now)}.md`;
}

/** Trigger an offline Blob download of Markdown content. */
export function downloadMarkdown(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
