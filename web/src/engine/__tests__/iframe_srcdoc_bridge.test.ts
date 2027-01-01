import { describe, expect, it } from 'vitest';
import {
  acquireIframeSrcdocBridge,
  registerIframeSrcdoc,
  unregisterIframeSrcdoc,
} from '../iframeSrcdocBridge';

describe('iframeSrcdocBridge', () => {
  it('redirects registered chapter blob URLs to iframe.srcdoc without setting src attribute', () => {
    const release = acquireIframeSrcdocBridge();
    try {
      const blobUrl = 'blob:https://books.example/ch1-uuid';
      const html = '<!DOCTYPE html>\n<html><body><p>第一章</p></body></html>';
      registerIframeSrcdoc(blobUrl, html);

      const iframe = document.createElement('iframe');
      iframe.src = blobUrl;

      expect(iframe.getAttribute('src')).toBeNull();
      expect(iframe.srcdoc).toBe(html);

      // Non-registered URLs still pass through to native iframe.src
      const other = document.createElement('iframe');
      other.src = 'https://books.example/plain';
      expect(other.getAttribute('src')).toBe('https://books.example/plain');
      expect(other.srcdoc).toBe('');

      unregisterIframeSrcdoc(blobUrl);
    } finally {
      release();
    }
  });
});
