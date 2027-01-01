import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildNotesExportFilename,
  formatAllNotesMarkdown,
  formatBookNotesMarkdown,
  formatIsoDateUtc,
  sanitizeFilenamePart,
} from '../exportMarkdown';
import { MarkdownPreview, parseMarkdownBlocks, tokenizeInline } from '../markdownPreview';
import {
  dismissDailyReview,
  formatNoteDate,
  isDailyReviewDismissed,
  localDateKey,
  parseAuthors,
  resolveBookDisplay,
  selectDailyReviewNotes,
} from '../notesUtils';

function renderMarkdown(markdown: string): string {
  return renderToStaticMarkup(createElement(MarkdownPreview, { markdown }));
}

describe('formatBookNotesMarkdown', () => {
  it('formats title, quotes, and notes into clean markdown', () => {
    const md = formatBookNotesMarkdown('纸页与光影', ['林清风'], [
      {
        quote_text: '翻动书页的节奏应当舒缓自然',
        note_markdown: '节奏感很重要',
        color: 'yellow',
        updated_at: 1735689600000,
      },
    ]);
    expect(md).toContain('# 纸页与光影');
    expect(md).toContain('> 翻动书页的节奏应当舒缓自然');
    expect(md).toContain('节奏感很重要');
  });

  it('includes authors line and deterministic UTC ISO date headings', () => {
    const md = formatBookNotesMarkdown('纸页与光影', ['林清风', '顾青'], [
      {
        quote_text: '翻动书页的节奏应当舒缓自然',
        note_markdown: '节奏感很重要',
        color: 'yellow',
        updated_at: 1735689600000,
      },
    ]);
    expect(md).toContain('作者：林清风、顾青');
    expect(md).toContain('## 2025-01-01');
    expect(md).toBe(
      [
        '# 纸页与光影',
        '',
        '作者：林清风、顾青',
        '',
        '## 2025-01-01',
        '',
        '> 翻动书页的节奏应当舒缓自然',
        '',
        '节奏感很重要',
        '',
      ].join('\n'),
    );
  });

  it('prefixes every line of a multi-line quote with a blockquote marker', () => {
    const md = formatBookNotesMarkdown('书', [], [
      { quote_text: '第一行\n第二行', note_markdown: '', updated_at: 1735689600000 },
    ]);
    expect(md).toContain('> 第一行\n> 第二行');
    expect(md).not.toContain('作者：');
  });

  it('orders notes newest-first and ignores missing note bodies without crashing', () => {
    const md = formatBookNotesMarkdown('书', [], [
      { quote_text: '旧摘录', note_markdown: '', updated_at: 1735689600000 },
      { quote_text: '新摘录', note_markdown: '新批注', updated_at: 1735776000000 },
    ]);
    expect(md.indexOf('## 2025-01-02')).toBeLessThan(md.indexOf('## 2025-01-01'));
    expect(md.indexOf('新摘录')).toBeLessThan(md.indexOf('旧摘录'));
    expect(md).not.toContain('\n\n\n');
  });

  it('handles empty notes and invalid timestamps safely', () => {
    const empty = formatBookNotesMarkdown('空书', ['作者'], []);
    expect(empty).toContain('# 空书');
    expect(empty).toContain('作者：作者');
    expect(empty).toContain('暂无划线或笔记');

    const invalid = formatBookNotesMarkdown('书', [], [
      { quote_text: '摘录', note_markdown: '批注', updated_at: 0 },
    ]);
    expect(invalid).toContain('## 未知日期');
    expect(formatIsoDateUtc(Number.NaN)).toBe('未知日期');
    expect(formatIsoDateUtc(-1)).toBe('未知日期');
  });

  it('keeps raw markdown untouched rather than escaping it destructively', () => {
    const md = formatBookNotesMarkdown('书', [], [
      {
        quote_text: '**重点** <b>原样</b>',
        note_markdown: '- 条目一\n- 条目二',
        updated_at: 1735689600000,
      },
    ]);
    expect(md).toContain('> **重点** <b>原样</b>');
    expect(md).toContain('- 条目一\n- 条目二');
  });
});

describe('formatAllNotesMarkdown', () => {
  it('combines multiple books into one markdown document', () => {
    const md = formatAllNotesMarkdown([
      {
        bookTitle: '第一本书',
        authors: ['甲'],
        notes: [
          {
            quote_text: '摘录一',
            note_markdown: '笔记一',
            updated_at: 1735689600000,
          },
        ],
      },
      {
        bookTitle: '第二本书',
        authors: ['乙'],
        notes: [
          {
            quote_text: '摘录二',
            note_markdown: '',
            updated_at: 1735776000000,
          },
        ],
      },
    ]);
    expect(md).toContain('# 第一本书');
    expect(md).toContain('# 第二本书');
    expect(md).toContain('---');
    expect(md.indexOf('# 第一本书')).toBeLessThan(md.indexOf('# 第二本书'));
  });

  it('returns a friendly placeholder when there are no books', () => {
    const md = formatAllNotesMarkdown([]);
    expect(md).toContain('# 读书笔记');
    expect(md).toContain('暂无划线或笔记');
  });
});

describe('export filename helpers', () => {
  it('sanitizes book titles and falls back to dated filenames', () => {
    const now = new Date(2027, 0, 2, 12, 0, 0);
    expect(buildNotesExportFilename(null, now)).toBe('读书笔记-2027-01-02.md');
    expect(buildNotesExportFilename('   ', now)).toBe('读书笔记-2027-01-02.md');

    const named = buildNotesExportFilename('纸页/光影:测试*?<>|', now);
    expect(named.startsWith('《')).toBe(true);
    expect(named.endsWith('》笔记.md')).toBe(true);
    expect(named).not.toMatch(/[\\/:*?"<>|]/);
    expect(sanitizeFilenamePart('///')).toBe('未命名');
  });
});

describe('MarkdownPreview safety and formatting', () => {
  it('tokenizes bold, italic, and code without touching plain text', () => {
    const tokens = tokenizeInline('**粗体** 与 *斜体* 和 `code`');
    expect(tokens).toContainEqual({
      type: 'bold',
      children: [{ type: 'text', value: '粗体' }],
    });
    expect(tokens).toContainEqual({
      type: 'italic',
      children: [{ type: 'text', value: '斜体' }],
    });
    expect(tokens).toContainEqual({ type: 'code', value: 'code' });

    const underscore = tokenizeInline('_强调_ 与 snake_case_name');
    expect(underscore).toContainEqual({
      type: 'italic',
      children: [{ type: 'text', value: '强调' }],
    });
    expect(underscore.some((t) => t.type === 'text' && t.value.includes('snake_case_name'))).toBe(
      true,
    );
  });

  it('renders paragraphs, line breaks, lists, bold, italic, and inline code', () => {
    const html = renderMarkdown(
      '**粗体** 与 *斜体* 与 `const x = 1`\n第二行\n\n- 第一项\n- 第二项\n\n1. 一步\n2. 两步',
    );
    expect(html).toContain('<strong');
    expect(html).toContain('粗体');
    expect(html).toContain('<em');
    expect(html).toContain('<code');
    expect(html).toContain('const x = 1');
    expect(html).toContain('<br/>');
    expect(html).toContain('<ul');
    expect(html).toContain('<li>第一项</li>');
    expect(html).toContain('<ol start="1"');
    expect(html).toContain('<li>一步</li>');
  });

  it('parses blocks with ordered list starts and mixed content', () => {
    const blocks = parseMarkdownBlocks('3. 第三\n4. 第四\n\n段落');
    expect(blocks[0]).toMatchObject({ type: 'ordered_list', start: 3 });
    expect(blocks[1]).toMatchObject({ type: 'paragraph' });
  });

  it('keeps XSS payloads as escaped text and never emits raw HTML tags', () => {
    const html = renderMarkdown(
      '<img src=x onerror=alert(1)>\n<script>alert("xss")</script>\n[x](javascript:alert(1))',
    );
    expect(html.toLowerCase()).not.toContain('<img');
    expect(html.toLowerCase()).not.toContain('<script');
    expect(html.toLowerCase()).not.toContain('<a ');
    expect(html).toContain('&lt;img');
    expect(html).toContain('&lt;script');
    expect(html).toContain('[x](javascript:alert(1))');
  });

  it('renders empty markdown as nothing', () => {
    expect(renderMarkdown('')).toBe('');
  });
});

describe('date and book metadata helpers', () => {
  it('formats dates year-aware and handles invalid timestamps', () => {
    const sameYear = new Date(2025, 2, 4, 12, 0, 0).getTime();
    expect(formatNoteDate(sameYear, new Date(2025, 6, 1))).toBe('3月4日');
    expect(formatNoteDate(sameYear, new Date(2027, 0, 2))).toBe('2025年3月4日');
    expect(formatNoteDate(0)).toBe('日期未知');
    expect(formatNoteDate(Number.NaN)).toBe('日期未知');
    expect(formatNoteDate(-100)).toBe('日期未知');
  });

  it('builds local date keys deterministically', () => {
    expect(localDateKey(new Date(2027, 0, 2, 23, 59, 59))).toBe('2027-01-02');
    expect(localDateKey(new Date(2027, 11, 31, 0, 0, 0))).toBe('2027-12-31');
  });

  it('parses authors JSON and resolves book display metadata safely', () => {
    expect(parseAuthors('["林清风", " 顾青 ", 42, ""]')).toEqual(['林清风', '顾青']);
    expect(parseAuthors('not json')).toEqual([]);
    expect(parseAuthors(null)).toEqual([]);
    expect(
      resolveBookDisplay({ title: '原名', custom_title: '自定义', authors_json: '["作者"]' }),
    ).toEqual({ title: '自定义', authors: ['作者'] });
    expect(resolveBookDisplay(undefined)).toEqual({ title: '未知书籍', authors: [] });
  });
});

describe('daily review selection', () => {
  const notes = Array.from({ length: 10 }, (_, i) => ({
    id: `n${i + 1}`,
    deleted_at: null as number | null,
  }));

  afterEach(() => {
    window.localStorage.clear();
  });

  it('selects three notes deterministically for a given date seed', () => {
    const first = selectDailyReviewNotes(notes, '2027-01-02', 3);
    expect(first.map((n) => n.id)).toEqual(['n9', 'n8', 'n5']);
    expect(selectDailyReviewNotes(notes, '2027-01-02', 3).map((n) => n.id)).toEqual(
      first.map((n) => n.id),
    );
    expect(
      selectDailyReviewNotes([...notes].reverse(), '2027-01-02', 3).map((n) => n.id),
    ).toEqual(first.map((n) => n.id));
  });

  it('changes the selection when the date seed changes', () => {
    const dayOne = selectDailyReviewNotes(notes, '2027-01-02', 3).map((n) => n.id);
    const dayTwo = selectDailyReviewNotes(notes, '2027-01-03', 3).map((n) => n.id);
    expect(dayTwo).not.toEqual(dayOne);
  });

  it('excludes deleted notes and handles small or empty sets', () => {
    const small = [
      { id: 'a', deleted_at: null },
      { id: 'b', deleted_at: 123 },
      { id: 'c', deleted_at: null },
    ];
    const picked = selectDailyReviewNotes(small, '2027-01-02', 3).map((n) => n.id).sort();
    expect(picked).toEqual(['a', 'c']);
    expect(selectDailyReviewNotes([{ id: 'x', deleted_at: 99 }], '2027-01-02')).toEqual([]);
    expect(selectDailyReviewNotes([], '2027-01-02')).toEqual([]);
  });

  it('tracks per-day dismissal in localStorage', () => {
    expect(isDailyReviewDismissed('2027-01-02')).toBe(false);
    dismissDailyReview('2027-01-02');
    expect(isDailyReviewDismissed('2027-01-02')).toBe(true);
    expect(isDailyReviewDismissed('2027-01-03')).toBe(false);
  });
});
