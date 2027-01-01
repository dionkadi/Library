import { useParams } from 'react-router-dom';

export function ReaderPage(_props: { syncEngine: unknown; runSync: () => Promise<void> }) {
  const { bookId } = useParams();
  return (
    <div data-testid="reader-canvas" className="p-6">
      Reader placeholder for {bookId}
    </div>
  );
}
