import { describe, expect, it } from 'vitest';
import { convertXhtmlToHtml } from '../xhtmlToHtml';

describe('convertXhtmlToHtml', () => {
  it('strips xml declaration, expands self-closing non-void tags, and removes scripts', () => {
    const xhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
  <head>
    <title/>
    <link rel="stylesheet" href="blob:https://books.example/style"/>
    <script>alert('xss')</script>
  </head>
  <body>
    <div class="chapter">
      <a id="p1"/>
      <p>正文内容</p>
      <div class="spacer"/>
    </div>
  </body>
</html>`;

    const html = convertXhtmlToHtml(xhtml);

    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).not.toContain('<?xml');
    expect(html).not.toContain('<script');
    expect(html).toContain('<title></title>');
    expect(html).toContain('<a id="p1"></a>');
    expect(html).toContain('<div class="spacer"></div>');
    expect(html).toContain('<p>正文内容</p>');
  });

  it('mirrors SVG xlink:href to href for cover images', () => {
    const xhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 600 800">
      <image xlink:href="blob:https://books.example/cover" width="600" height="800"/>
    </svg>
  </body>
</html>`;

    const html = convertXhtmlToHtml(xhtml);
    expect(html).toContain('href="blob:https://books.example/cover"');
  });

  it('gracefully falls back on malformed XML without throwing', () => {
    const broken = `<?xml version="1.0"?><html><body><p>unclosed`;
    const html = convertXhtmlToHtml(broken);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).not.toContain('<?xml');
    expect(html).toContain('unclosed');
  });
});
