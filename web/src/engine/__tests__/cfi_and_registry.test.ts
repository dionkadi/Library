import { describe, expect, it } from 'vitest';
import { findQuoteOffsets } from '../cfiFallback';
import { ActionRegistry } from '../actionRegistry';

describe('findQuoteOffsets & ActionRegistry', () => {
  it('disambiguates repeated quotes using prefix and suffix context', () => {
    const text = 'Alpha says hello world end. Beta says hello world finish.';
    const hit = findQuoteOffsets(text, 'hello world', 'Beta says ', ' finish.');
    expect(hit).not.toBeNull();
    expect(text.slice(hit!.start, hit!.end)).toBe('hello world');
    expect(hit!.start).toBeGreaterThan(25);
  });

  it('registers default and future plugin actions by placement', () => {
    const reg = new ActionRegistry();
    reg.register({ id: 'highlight', label: '高亮', icon: 'highlighter', placement: 'selection-popover', onTrigger: () => {} });
    reg.register({ id: 'ai-explain', label: 'AI 解释', icon: 'sparkles', placement: 'selection-popover', onTrigger: () => {} });
    reg.register({ id: 'notes-panel', label: '笔记', icon: 'notebook', placement: 'side-panel', onTrigger: () => {} });

    expect(reg.listByPlacement('selection-popover').map((a) => a.id)).toEqual(['highlight', 'ai-explain']);
    expect(reg.listByPlacement('side-panel').map((a) => a.id)).toEqual(['notes-panel']);
  });
});
