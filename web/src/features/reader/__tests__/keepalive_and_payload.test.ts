import { describe, expect, it } from 'vitest';
import { buildKeepaliveProgressPayload } from '../keepalive';
import { rangeFromTextOffsets } from '../../../engine/textRange';
import { themeHighlightColor } from '../../../engine/colors';

describe('reader helpers', () => {
  it('builds a valid backend progress payload including device_id', () => {
    const payload = buildKeepaliveProgressPayload(
      'book-1',
      { type: 'epub-cfi', cfi: 'epubcfi(/6/2!/4/2:0)', percentage: 0.4 },
      0.4,
      'dev-123',
      1700000000000,
    );
    const item = payload.progress[0];
    expect(item.book_id).toBe('book-1');
    expect(item.device_id).toBe('dev-123');
    expect(item.last_read_at).toBe(1700000000000);
    expect(item.progress_percent).toBe(0.4);
    expect(JSON.parse(item.progress_anchor_json)).toEqual({
      type: 'epub-cfi',
      cfi: 'epubcfi(/6/2!/4/2:0)',
      percentage: 0.4,
    });
  });

  it('includes shelf_status in keepalive payload when provided', () => {
    const payload = buildKeepaliveProgressPayload(
      'book-1',
      { type: 'epub-cfi', cfi: 'epubcfi(/6/2!/4/2:0)', percentage: 1 },
      1,
      'dev-123',
      1700000000000,
      'finished',
    );
    const item = payload.progress[0];
    expect(item.shelf_status).toBe('finished');
    expect(item.device_id).toBe('dev-123');
  });

  it('normalizes colors and builds text-offset ranges', () => {
    expect(themeHighlightColor('green')).toBe('#4ade80');
    expect(themeHighlightColor('#abcdef')).toBe('#abcdef');
    expect(themeHighlightColor('unknown')).toBe('#facc15');

    const doc = new DOMParser().parseFromString('<body><p>Hello world</p><p>Second line</p></body>', 'text/html');
    const range = rangeFromTextOffsets(doc, 6, 11);
    expect(range).not.toBeNull();
    expect(range?.toString()).toBe('world');
  });
});
