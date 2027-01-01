/** Normalize an annotation color name to a CSS color value. */
export function themeHighlightColor(color: string): string {
  switch (color) {
    case 'yellow':
      return '#facc15';
    case 'green':
      return '#4ade80';
    case 'blue':
      return '#60a5fa';
    case 'pink':
      return '#f472b6';
    case 'purple':
      return '#c084fc';
    default:
      return color.startsWith('#') ? color : '#facc15';
  }
}
