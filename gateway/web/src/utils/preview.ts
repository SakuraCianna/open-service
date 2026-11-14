export const TEXT_PREVIEW_LIMIT = 256 * 1024;

export async function readTextPreview(
  response: Response,
  signal: AbortSignal,
  maxBytes = TEXT_PREVIEW_LIMIT
): Promise<{ text: string; truncated: boolean }> {
  signal.throwIfAborted();
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let received = 0;
  let complete = false;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        complete = true;
        break;
      }
      const bytes = value.subarray(0, maxBytes - received);
      parts.push(decoder.decode(bytes, { stream: true }));
      received += bytes.length;
    }
    const rangeTotal = response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1];
    const expected = Number(rangeTotal ?? response.headers.get('content-length'));
    const truncated = expected > received || (!complete && (!Number.isFinite(expected) || expected === 0));
    if (complete || !truncated) parts.push(decoder.decode());
    return { text: parts.join(''), truncated };
  } finally {
    signal.removeEventListener('abort', abort);
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
