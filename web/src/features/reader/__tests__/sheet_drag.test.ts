import { describe, expect, it } from 'vitest';
import { shouldDismissSheet } from '../ReaderSettingsPanel';

describe('shouldDismissSheet', () => {
  it('dismisses on a long downward drag (> 96px) regardless of speed', () => {
    expect(shouldDismissSheet(100, 2000)).toBe(true);
    expect(shouldDismissSheet(97, 5000)).toBe(true);
  });

  it('dismisses on a fast downward flick (> 0.11 px/ms)', () => {
    expect(shouldDismissSheet(40, 200)).toBe(true);
    expect(shouldDismissSheet(12, 100)).toBe(true);
  });

  it('does not dismiss on a slow short drag', () => {
    expect(shouldDismissSheet(60, 2000)).toBe(false);
    expect(shouldDismissSheet(20, 500)).toBe(false);
  });

  it('ignores upward drags and small jitter', () => {
    expect(shouldDismissSheet(-120, 100)).toBe(false);
    expect(shouldDismissSheet(5, 1)).toBe(false);
    expect(shouldDismissSheet(0, 16)).toBe(false);
  });
});
