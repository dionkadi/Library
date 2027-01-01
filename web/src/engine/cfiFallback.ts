export function findQuoteOffsets(
  chapterText: string,
  quote: string,
  prefix: string,
  suffix: string,
): { start: number; end: number } | null {
  if (!quote) return null;
  let bestIndex = -1;
  let bestScore = -1;
  let searchFrom = 0;

  while (searchFrom < chapterText.length) {
    const idx = chapterText.indexOf(quote, searchFrom);
    if (idx === -1) break;
    let score = 0;
    if (prefix) {
      const actualPrefix = chapterText.slice(Math.max(0, idx - prefix.length), idx);
      if (actualPrefix.endsWith(prefix)) score += 2;
      else if (actualPrefix.includes(prefix.slice(-10))) score += 1;
    }
    if (suffix) {
      const actualSuffix = chapterText.slice(idx + quote.length, idx + quote.length + suffix.length);
      if (actualSuffix.startsWith(suffix)) score += 2;
      else if (actualSuffix.includes(suffix.slice(0, 10))) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
    }
    searchFrom = idx + 1;
  }

  if (bestIndex === -1) return null;
  return { start: bestIndex, end: bestIndex + quote.length };
}
