self.onmessage = async (event: MessageEvent<{ buffer: ArrayBuffer }>) => {
  const { buffer } = event.data;
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    const hex = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    self.postMessage({ hex });
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : 'hash failed' });
  }
};
