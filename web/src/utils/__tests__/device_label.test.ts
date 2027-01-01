import { describe, it, expect } from 'vitest';
import { formatDeviceName } from '../deviceLabel';

describe('formatDeviceName', () => {
  it('parses common desktop and mobile user agents into short human labels', () => {
    expect(
      formatDeviceName('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like'),
    ).toBe('Web 浏览器 · Linux');
    expect(
      formatDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1'),
    ).toBe('Safari · iPhone');
    expect(formatDeviceName('Chrome · macOS')).toBe('Chrome · macOS');
  });

  it('handles desktop browsers, edge, firefox and wechat', () => {
    expect(
      formatDeviceName(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('Chrome · Linux');
    expect(
      formatDeviceName(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      ),
    ).toBe('Edge · Windows');
    expect(
      formatDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0'),
    ).toBe('Firefox · macOS');
    expect(
      formatDeviceName(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.50',
      ),
    ).toBe('微信 · Android');
  });

  it('handles iOS variants and unknown inputs gracefully', () => {
    expect(
      formatDeviceName(
        'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari · iPad');
    expect(
      formatDeviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Chrome · iPhone');
    expect(
      formatDeviceName(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      ),
    ).toBe('Chrome · Android');
    expect(formatDeviceName('')).toBe('未知设备');
    expect(formatDeviceName('   ')).toBe('未知设备');
    expect(formatDeviceName('unknown-client')).toBe('未知设备');
  });
});
