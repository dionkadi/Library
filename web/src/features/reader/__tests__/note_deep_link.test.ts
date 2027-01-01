import { describe, it, expect } from 'vitest';
import type { Anchor } from '../../../engine/types';
import {
  createProgressSuppressionState,
  resolveInitialReaderTarget,
  resumeProgressRecording,
  shouldRecordRelocate,
} from '../readerNavigation';

const bookAnchor: Anchor = { type: 'epub-cfi', cfi: 'epubcfi(/6/10!/4/2)', percentage: 0.42 };
const noteAnchor: Anchor = { type: 'epub-cfi', cfi: 'epubcfi(/6/2!/4/2)', percentage: 0.12 };

describe('resolveInitialReaderTarget', () => {
  it('returns the matching note anchor and highlight id when ?note matches', () => {
    const result = resolveInitialReaderTarget(
      bookAnchor,
      [
        { id: 'other', anchor: bookAnchor },
        { id: 'note-1', anchor: noteAnchor },
      ],
      'note-1',
    );
    expect(result).toEqual({ anchor: noteAnchor, highlightNoteId: 'note-1' });
  });

  it('gives the note anchor precedence over saved book progress', () => {
    const result = resolveInitialReaderTarget(bookAnchor, [{ id: 'note-1', anchor: noteAnchor }], 'note-1');
    expect(result.highlightNoteId).toBe('note-1');
    expect(result.anchor).not.toEqual(bookAnchor);
    expect(result.anchor).toEqual(noteAnchor);
  });

  it('falls back to the book anchor when no note param is present', () => {
    const result = resolveInitialReaderTarget(bookAnchor, [{ id: 'note-1', anchor: noteAnchor }], null);
    expect(result).toEqual({ anchor: bookAnchor, highlightNoteId: null });
  });

  it('falls back to the book anchor for an unknown note id', () => {
    const result = resolveInitialReaderTarget(bookAnchor, [{ id: 'note-1', anchor: noteAnchor }], 'missing');
    expect(result).toEqual({ anchor: bookAnchor, highlightNoteId: null });
  });

  it('falls back to the book anchor when the matched note has a null anchor', () => {
    const result = resolveInitialReaderTarget(bookAnchor, [{ id: 'note-1', anchor: null }], 'note-1');
    expect(result).toEqual({ anchor: bookAnchor, highlightNoteId: null });
  });

  it('returns null anchors safely when there is no progress and no match', () => {
    expect(resolveInitialReaderTarget(null, [], 'missing')).toEqual({
      anchor: null,
      highlightNoteId: null,
    });
    expect(resolveInitialReaderTarget(null, [], undefined)).toEqual({
      anchor: null,
      highlightNoteId: null,
    });
  });
});

describe('progress suppression for note deep links', () => {
  it('suppresses initial relocate progress writes when opening a note deep link', () => {
    expect(shouldRecordRelocate(true, false)).toBe(false);
  });

  it('records progress once user navigation/interaction clears suppression', () => {
    expect(shouldRecordRelocate(true, true)).toBe(true);
    expect(shouldRecordRelocate(false, false)).toBe(true);
    expect(shouldRecordRelocate(false, true)).toBe(true);
  });

  it('transitions from suppressed to recording on user interaction', () => {
    const initial = createProgressSuppressionState(true);
    expect(initial.suppressed).toBe(true);
    expect(shouldRecordRelocate(initial.suppressed, false)).toBe(false);

    const resumed = resumeProgressRecording(initial);
    expect(resumed.suppressed).toBe(false);
    expect(shouldRecordRelocate(resumed.suppressed, false)).toBe(true);
  });

  it('does not suppress normal non-deep-link opens', () => {
    const initial = createProgressSuppressionState(false);
    expect(initial.suppressed).toBe(false);
    expect(resumeProgressRecording(initial)).toBe(initial);
  });
});
