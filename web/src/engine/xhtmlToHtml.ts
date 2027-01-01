const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/**
 * Convert an EPUB XHTML document string into a standards-mode HTML5 document string.
 *
 * Why: Mobile browsers (especially iOS Safari, WKWebView, Quark/UC/WeChat browsers)
 * frequently refuse to render `blob:` URLs with MIME type `application/xhtml+xml`
 * inside sandboxed iframes and instead trigger a file download dialog for `.xhtml`.
 *
 * Re-serializing through an HTMLDocument guarantees:
 * 1. XML declaration (`<?xml ...?>`) is removed and `<!DOCTYPE html>` is present.
 * 2. Self-closing non-void XML elements (`<title/>`, `<a id="x"/>`, `<div/>`) become
 *    valid paired HTML5 tags so layout and links never break.
 * 3. `<script>` tags are stripped as defense-in-depth.
 * 4. SVG `xlink:href` attributes are mirrored to `href` for consistent image rendering.
 * 5. Exact DOM element hierarchy & IDs are preserved so EPUB CFI locations remain valid.
 */
export function convertXhtmlToHtml(xhtml: string): string {
  try {
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(xhtml, 'application/xhtml+xml');
    const parseError = xmlDoc.querySelector('parsererror');
    if (parseError || !xmlDoc.documentElement) {
      return fallbackStripXmlDecl(xhtml);
    }

    // Strip scripts before serialization
    for (const script of Array.from(xmlDoc.getElementsByTagName('script'))) {
      script.parentNode?.removeChild(script);
    }
    for (const script of Array.from(xmlDoc.getElementsByTagNameNS('http://www.w3.org/1999/xhtml', 'script'))) {
      script.parentNode?.removeChild(script);
    }

    // Mirror SVG xlink:href -> href so covers/illustrations render cleanly in HTML5 mode
    for (const el of Array.from(xmlDoc.getElementsByTagNameNS(SVG_NS, '*'))) {
      const xlinkHref = el.getAttributeNS(XLINK_NS, 'href');
      if (xlinkHref && !el.getAttribute('href')) {
        el.setAttribute('href', xlinkHref);
      }
    }

    const htmlDoc = document.implementation.createHTMLDocument('');
    const imported = htmlDoc.importNode(xmlDoc.documentElement, true);
    htmlDoc.replaceChild(imported, htmlDoc.documentElement);

    return `<!DOCTYPE html>\n${htmlDoc.documentElement.outerHTML}`;
  } catch {
    return fallbackStripXmlDecl(xhtml);
  }
}

function fallbackStripXmlDecl(raw: string): string {
  const cleaned = raw
    .replace(/^\uFEFF?\s*<\?xml[\s\S]*?\?>\s*/i, '')
    .replace(/<!DOCTYPE[\s\S]*?>\s*/i, '');
  return `<!DOCTYPE html>\n${cleaned}`;
}
