import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { computeFileSha256 } from '../src/utils/sha256.ts';
import { readTextPreview } from '../src/utils/preview.ts';
import { copyText } from '../src/utils/clipboard.ts';

test('SHA-256 matches empty, known and multiple-slice files', async () => {
  for (const data of [Buffer.alloc(0), Buffer.from('abc'), Buffer.alloc(4 * 1024 * 1024 + 17, 0x61)]) {
    const file = new File([data], 'test.bin');
    assert.equal(await computeFileSha256(file), createHash('sha256').update(data).digest('hex'));
  }
});

test('SHA-256 stops before another file slice after cancellation', async () => {
  const controller = new AbortController();
  let progressCalls = 0;
  await assert.rejects(computeFileSha256(new File([new Uint8Array(5 * 1024 * 1024)], 'test.bin'), () => {
    progressCalls += 1;
    controller.abort();
  }, controller.signal), { name: 'AbortError' });
  assert.equal(progressCalls, 1);
  await assert.rejects(computeFileSha256(new File([], 'empty'), undefined, controller.signal), { name: 'AbortError' });
});

test('text preview cancels a server that ignores Range at the byte limit', async () => {
  let pulls = 0;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(16).fill(65));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }));
  assert.deepEqual(await readTextPreview(response, new AbortController().signal, 16), { text: 'A'.repeat(16), truncated: true });
  assert.equal(pulls, 1);
  assert.equal(cancelled, true);
});

test('text preview preserves UTF-8 and marks a partial range', async () => {
  const signal = new AbortController().signal;
  assert.deepEqual(await readTextPreview(new Response('a中', { headers: { 'content-length': '4' } }), signal, 3), { text: 'a', truncated: true });
  assert.deepEqual(await readTextPreview(new Response('abc', { headers: { 'content-range': 'bytes 0-2/100', 'content-length': '3' } }), signal, 16), { text: 'abc', truncated: true });
  assert.deepEqual(await readTextPreview(new Response('中文'), signal, 16), { text: '中文', truncated: false });
});

test('text preview cancels a blocked read when its view closes', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const preview = readTextPreview(new Response(new ReadableStream({ cancel() { cancelled = true; } })), controller.signal, 16);
  controller.abort();
  await assert.rejects(preview, { name: 'AbortError' });
  assert.equal(cancelled, true);
});

function browserGlobals({ clipboard, legacyCopy = false, promptThrows = false } = {}) {
  const names = ['navigator', 'document', 'window'];
  const descriptors = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const state = { text: null, manual: null, removed: false, focused: false };
  const input = { value: '', style: {}, setAttribute() {}, select() {}, remove() { state.removed = true; } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    activeElement: { focus() { state.focused = true; } },
    createElement() { return input; },
    body: { appendChild() {} },
    execCommand() { state.text = input.value; return legacyCopy; },
  } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    prompt(_message, value) { state.manual = value; if (promptThrows) throw new Error('blocked'); },
  } });
  return { state, restore() {
    names.forEach((name, i) => {
      if (descriptors[i]) Object.defineProperty(globalThis, name, descriptors[i]);
      else delete globalThis[name];
    });
  } };
}

test('clipboard uses the HTTP-compatible fallback after permission rejection', async () => {
  const browser = browserGlobals({ clipboard: { async writeText() { throw new Error('denied'); } }, legacyCopy: true });
  try {
    assert.equal(await copyText('https://example.test/s/token'), true);
    assert.equal(browser.state.text, 'https://example.test/s/token');
    assert.equal(browser.state.removed, true);
    assert.equal(browser.state.focused, true);
  } finally { browser.restore(); }
});

test('clipboard returns false and retains a manual link when browser APIs fail', async () => {
  const browser = browserGlobals({ promptThrows: true });
  try {
    assert.equal(await copyText('manual-link'), false);
    assert.equal(browser.state.manual, 'manual-link');
  } finally { browser.restore(); }
});
