import type { Anchor } from '../../engine/types';

export interface ReaderTargetNote {
  id: string;
  anchor: Anchor | null;
}

export interface ResolvedReaderTarget {
  anchor: Anchor | null;
  highlightNoteId: string | null;
}

/**
 * Progress recording decision while a `?note=` deep link is open.
 *
 * State machine:
 * - Opening at a note anchor suppresses relocate-driven progress saving until
 *   the reader genuinely interacts/navigates (so opening a highlight never
 *   overwrites the user's real reading position).
 * - Once suppression is lifted by user interaction/navigation, normal relocate
 *   recording resumes and the new user-selected location becomes progress.
 * - Non-deep-link opens are never suppressed.
 */
export interface ProgressSuppressionState {
  suppressed: boolean;
}

export function createProgressSuppressionState(isNoteDeepLink: boolean): ProgressSuppressionState {
  return { suppressed: isNoteDeepLink };
}

export function resumeProgressRecording(state: ProgressSuppressionState): ProgressSuppressionState {
  return state.suppressed ? { suppressed: false } : state;
}

export function shouldRecordRelocate(
  progressSuppressed: boolean,
  isUserInitiated: boolean,
): boolean {
  return isUserInitiated || !progressSuppressed;
}

/**
 * Resolve where the reader should open. A `?note=<id>` deep link takes
 * precedence over saved book progress when it matches a local annotation with
 * a usable anchor; otherwise fall back to the book's saved progress anchor.
 */
export function resolveInitialReaderTarget(
  bookAnchor: Anchor | null,
  notes: ReadonlyArray<ReaderTargetNote>,
  noteIdParam: string | null | undefined,
): ResolvedReaderTarget {
  if (!noteIdParam) {
    return { anchor: bookAnchor, highlightNoteId: null };
  }
  const match = notes.find((note) => note.id === noteIdParam);
  if (!match || !match.anchor) {
    return { anchor: bookAnchor, highlightNoteId: null };
  }
  return { anchor: match.anchor, highlightNoteId: match.id };
}
