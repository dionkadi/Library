import type { ReaderAction } from './types';

export class ActionRegistry {
  private actions: ReaderAction[] = [];

  register(action: ReaderAction) {
    this.actions = [...this.actions.filter((a) => a.id !== action.id), action];
  }

  listByPlacement(placement: ReaderAction['placement']): ReaderAction[] {
    return this.actions.filter((a) => a.placement === placement);
  }
}

export const readerActionRegistry = new ActionRegistry();

// Built-in actions (Sub-project 2 plugins can register additional actions here)
readerActionRegistry.register({
  id: 'highlight',
  label: '高亮',
  icon: 'highlighter',
  placement: 'selection-popover',
  onTrigger: () => {},
});
readerActionRegistry.register({
  id: 'note',
  label: '笔记',
  icon: 'notebook-pen',
  placement: 'selection-popover',
  onTrigger: () => {},
});
readerActionRegistry.register({
  id: 'copy',
  label: '复制',
  icon: 'copy',
  placement: 'selection-popover',
  onTrigger: () => {},
});
