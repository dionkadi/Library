import { Fragment, useMemo, type ReactNode } from 'react';

export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'bold'; children: InlineToken[] }
  | { type: 'italic'; children: InlineToken[] }
  | { type: 'code'; value: string };

export type MarkdownBlock =
  | { type: 'paragraph'; lines: InlineToken[][] }
  | { type: 'unordered_list'; items: InlineToken[][] }
  | { type: 'ordered_list'; start: number; items: InlineToken[][] };

const MAX_INLINE_DEPTH = 8;
const WORD_CHAR = /[A-Za-z0-9]/;

function pushText(tokens: InlineToken[], value: string): void {
  if (!value) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === 'text') {
    last.value += value;
  } else {
    tokens.push({ type: 'text', value });
  }
}

/**
 * Tokenize inline Markdown (`**bold**`, `*italic*`, `_italic_`, `` `code` ``).
 * Produces structured tokens only — no HTML parsing or raw HTML support, so
 * user-supplied markup is always rendered as escaped text by React.
 */
export function tokenizeInline(input: string, depth = 0): InlineToken[] {
  const tokens: InlineToken[] = [];
  let buffer = '';
  let i = 0;

  const flush = () => {
    if (buffer) {
      pushText(tokens, buffer);
      buffer = '';
    }
  };

  while (i < input.length) {
    const ch = input[i];

    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end !== -1) {
        flush();
        tokens.push({ type: 'code', value: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    if (ch === '*' || ch === '_') {
      const isDouble = input[i + 1] === ch;
      const marker = isDouble ? ch + ch : ch;
      const contentStart = i + marker.length;
      const nextChar = input[contentStart];
      const prevChar = i > 0 ? input[i - 1] : '';
      const canOpen =
        nextChar !== undefined &&
        !/\s/.test(nextChar) &&
        !(ch === '_' && WORD_CHAR.test(prevChar));

      if (canOpen && depth < MAX_INLINE_DEPTH) {
        let close = -1;
        let search = contentStart;
        while (search < input.length) {
          const idx = input.indexOf(marker, search);
          if (idx === -1) break;
          const before = input[idx - 1];
          const after = input[idx + marker.length];
          const validClose =
            idx > contentStart &&
            before !== undefined &&
            !/\s/.test(before) &&
            !(ch === '_' && after !== undefined && WORD_CHAR.test(after));
          if (validClose) {
            close = idx;
            break;
          }
          search = idx + 1;
        }
        if (close !== -1) {
          flush();
          const children = tokenizeInline(input.slice(contentStart, close), depth + 1);
          tokens.push(isDouble ? { type: 'bold', children } : { type: 'italic', children });
          i = close + marker.length;
          continue;
        }
      }

      buffer += ch;
      i += 1;
      continue;
    }

    buffer += ch;
    i += 1;
  }

  flush();
  return tokens;
}

/** Parse block-level Markdown: paragraphs/line breaks and unordered/ordered lists. */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const normalized = (markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraphLines: string[] = [];
  let list:
    | { type: 'unordered_list' }
    | { type: 'ordered_list'; start: number }
    | null = null;
  let listItems: InlineToken[][] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push({
      type: 'paragraph',
      lines: paragraphLines.map((line) => tokenizeInline(line)),
    });
    paragraphLines = [];
  };

  const flushList = () => {
    if (!list) return;
    if (list.type === 'unordered_list') {
      blocks.push({ type: 'unordered_list', items: listItems });
    } else {
      blocks.push({ type: 'ordered_list', start: list.start, items: listItems });
    }
    list = null;
    listItems = [];
  };

  for (const line of lines) {
    if (line.trim() === '') {
      flushParagraph();
      flushList();
      continue;
    }

    const unordered = line.match(/^\s*[-*+]\s+(.*)$/);
    const ordered = line.match(/^\s*(\d+)[.)]\s+(.*)$/);

    if (unordered) {
      flushParagraph();
      if (list && list.type !== 'unordered_list') flushList();
      if (!list) list = { type: 'unordered_list' };
      listItems.push(tokenizeInline(unordered[1]));
      continue;
    }

    if (ordered) {
      flushParagraph();
      if (list && list.type !== 'ordered_list') flushList();
      if (!list) {
        list = { type: 'ordered_list', start: Number.parseInt(ordered[1], 10) || 1 };
      }
      listItems.push(tokenizeInline(ordered[2]));
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushList();
  return blocks;
}

function renderInlineTokens(tokens: InlineToken[]): ReactNode {
  return tokens.map((token, index) => {
    switch (token.type) {
      case 'text':
        return <Fragment key={index}>{token.value}</Fragment>;
      case 'bold':
        return (
          <strong key={index} className="font-semibold">
            {renderInlineTokens(token.children)}
          </strong>
        );
      case 'italic':
        return (
          <em key={index} className="italic">
            {renderInlineTokens(token.children)}
          </em>
        );
      case 'code':
        return (
          <code
            key={index}
            className="rounded bg-black/10 px-1 py-0.5 font-mono text-[0.9em] break-all"
          >
            {token.value}
          </code>
        );
    }
  });
}

/**
 * Safe Markdown preview rendered as React elements. User input is never
 * injected as HTML (no `dangerouslySetInnerHTML`), so `<script>` / event-handler
 * payloads stay literal text.
 */
export function MarkdownPreview({
  markdown,
  className = '',
}: {
  markdown: string;
  className?: string;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(markdown), [markdown]);
  if (blocks.length === 0) return null;

  return (
    <div className={`min-w-0 break-words [overflow-wrap:anywhere] ${className}`}>
      {blocks.map((block, index) => {
        if (block.type === 'paragraph') {
          return (
            <p key={index} className="my-1 first:mt-0 last:mb-0">
              {block.lines.map((tokens, lineIndex) => (
                <Fragment key={lineIndex}>
                  {lineIndex > 0 && <br />}
                  {renderInlineTokens(tokens)}
                </Fragment>
              ))}
            </p>
          );
        }
        if (block.type === 'unordered_list') {
          return (
            <ul key={index} className="my-1 list-disc space-y-0.5 pl-5 first:mt-0 last:mb-0">
              {block.items.map((tokens, itemIndex) => (
                <li key={itemIndex}>{renderInlineTokens(tokens)}</li>
              ))}
            </ul>
          );
        }
        return (
          <ol
            key={index}
            start={block.start}
            className="my-1 list-decimal space-y-0.5 pl-5 first:mt-0 last:mb-0"
          >
            {block.items.map((tokens, itemIndex) => (
              <li key={itemIndex}>{renderInlineTokens(tokens)}</li>
            ))}
          </ol>
        );
      })}
    </div>
  );
}
