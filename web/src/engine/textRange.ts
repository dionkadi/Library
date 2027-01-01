/** Build a DOM Range from character offsets into the document body's text content. */
export function rangeFromTextOffsets(doc: Document, start: number, end: number): Range | null {
  if (!doc.body || end <= start) return null;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let startNode: { node: Text; offset: number } | null = null;
  let endNode: { node: Text; offset: number } | null = null;
  let node = walker.nextNode();
  while (node) {
    const text = node as Text;
    const len = text.nodeValue?.length ?? 0;
    const nextOffset = offset + len;
    if (!startNode && start < nextOffset) {
      startNode = { node: text, offset: Math.max(0, start - offset) };
    }
    if (startNode && !endNode && end <= nextOffset) {
      endNode = { node: text, offset: Math.max(0, end - offset) };
      break;
    }
    offset = nextOffset;
    node = walker.nextNode();
  }
  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  range.setStart(startNode.node, startNode.offset);
  range.setEnd(endNode.node, endNode.offset);
  return range;
}
