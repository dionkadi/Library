import { readerActionRegistry } from '../../engine/actionRegistry';
import type { Anchor } from '../../engine/types';

export function SelectionPopover({
  bookId,
  quote,
  anchor,
  onHighlight,
}: {
  bookId: string;
  quote: string;
  anchor: Anchor;
  onHighlight: (color: string) => void;
}) {
  const actions = readerActionRegistry.listByPlacement('selection-popover');
  return (
    <div className="flex items-center gap-1 rounded-lg bg-slate-900 px-2 py-1 text-xs text-white shadow-lg">
      {actions.map((action) => (
        <button
          key={action.id}
          onClick={() => {
            if (action.id === 'highlight') onHighlight('yellow');
            else if (action.id === 'copy') void navigator.clipboard.writeText(quote);
            else action.onTrigger({ bookId, quote, anchor });
          }}
          className="rounded px-2 py-1 hover:bg-white/10"
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}
