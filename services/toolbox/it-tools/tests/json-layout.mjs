import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const upstream = process.env.IT_TOOLS_URL || 'http://open-service-it-tools:8080';
const reportDir = process.env.REPORT_DIR || '/reports';
const results = [];
const proxy = createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture');
  if (url.pathname === '/json-layout-fixture') {
    const mobile = url.searchParams.has('mobile');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#fff}iframe{display:block;border:0;margin:0 auto;width:${mobile ? 314 : 1250}px;height:${mobile ? 574 : 1000}px}</style>${mobile ? '<div style="height:270px"></div>' : ''}<iframe id="tool" src="/toolbox/data/json-prettify"></iframe>`);
    return;
  }
  const forward = request(new URL(req.url, upstream), { headers: { ...req.headers, host: new URL(upstream).host } }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  forward.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(forward);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const origin = `http://127.0.0.1:${proxy.address().port}`;
const profile = await mkdtemp(join(tmpdir(), 'json-layout-'));
const browser = spawn('/usr/bin/chromium', ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const endpoint = await new Promise((resolve, reject) => {
  let output = '';
  const timer = setTimeout(() => reject(new Error('Chromium startup timed out')), 15000);
  browser.stderr.on('data', chunk => {
    output += chunk.toString();
    const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (match) { clearTimeout(timer); resolve(match[1]); }
  });
  browser.once('exit', code => reject(new Error(`Chromium exited ${code}`)));
});
const debuggerOrigin = endpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '');
const target = await (await fetch(`${debuggerOrigin}/json/new?about:blank`, { method: 'PUT' })).json();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await once(socket, 'open');
const pending = new Map();
const exceptions = [];
let id = 0;
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.id) {
    const promise = pending.get(message.id);
    if (!promise) return;
    pending.delete(message.id);
    message.error ? promise.reject(new Error(JSON.stringify(message.error))) : promise.resolve(message.result);
  }
  if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
});
function send(method, params = {}) {
  const next = ++id;
  const promise = new Promise((resolve, reject) => pending.set(next, { resolve, reject }));
  socket.send(JSON.stringify({ id: next, method, params }));
  return promise;
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
const inside = expression => `(() => { const frame = document.querySelector('#tool'); const d = frame?.contentDocument; ${expression} })()`;
async function waitFor(expression) {
  const start = Date.now();
  while (Date.now() - start < 15000) {
    try { if (await evaluate(expression)) return; } catch { /* Navigation replaces the execution context. */ }
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error(`Timed out: ${expression}`);
}
async function setValue(selector, value) {
  await evaluate(inside(`const el = d.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); el.dispatchEvent(new Event('blur'));`));
}
async function screenshot(name) {
  const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(join(reportDir, name), Buffer.from(result.data, 'base64'));
}
async function check(name, fn) {
  const start = Date.now();
  await fn();
  results.push({ name, passed: true, durationMs: Date.now() - start });
  console.log(`PASS ${name}`);
}
await Promise.all(['Page.enable', 'Runtime.enable'].map(method => send(method)));
await send('Page.bringToFront');
await mkdir(reportDir, { recursive: true });
try {
  let mobileGeometry;
  await check('314px iframe: collapsed options and usable JSON input in the first viewport', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Page.navigate', { url: `${origin}/json-layout-fixture?mobile` });
    await waitFor(inside(`return !!d?.querySelector('[data-test-id="json-input"]');`));
    await evaluate(inside('return d.fonts.ready;'));
    mobileGeometry = await evaluate(inside(`const input = d.querySelector('[data-test-id="json-input"]'); const box = input.getBoundingClientRect(); const offset = frame.getBoundingClientRect().top; return { open: d.querySelector('details')?.open ?? true, frameWidth: frame.clientWidth, inputTop: offset + box.top, visibleInputHeight: Math.min(offset + box.bottom, innerHeight) - Math.max(offset + box.top, 0), documentWidth: d.documentElement.scrollWidth, viewportWidth: frame.clientWidth };`));
    assert.equal(mobileGeometry.frameWidth, 314);
    assert.ok(mobileGeometry.visibleInputHeight >= 160, JSON.stringify(mobileGeometry));
    assert.equal(mobileGeometry.open, false);
    assert.ok(mobileGeometry.documentWidth <= mobileGeometry.viewportWidth);
    await screenshot('mobile-json-collapsed.png');
  });
  await check('native keyboard disclosure: compact complete controls without horizontal overflow', async () => {
    await send('Page.bringToFront');
    const focus = await evaluate(inside(`d.querySelector('summary').focus(); return { outer: document.activeElement.id, inner: d.activeElement.tagName, focused: d.hasFocus() };`));
    assert.equal(focus.inner, 'SUMMARY', JSON.stringify(focus));
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitFor(inside(`return d.querySelector('details').open;`));
    const options = await evaluate(inside(`const details = d.querySelector('details'); return { switches: details.querySelectorAll('[role="switch"]').length, numberInputs: details.querySelectorAll('.n-input-number').length, schema: !!details.querySelector('.n-select'), height: details.getBoundingClientRect().height, scrollWidth: d.documentElement.scrollWidth, width: frame.clientWidth, feedbackHeight: Array.from(details.querySelectorAll('.n-form-item-feedback-wrapper')).reduce((sum, el) => sum + el.getBoundingClientRect().height, 0) };`));
    assert.equal(options.switches, 4);
    assert.equal(options.numberInputs, 1);
    assert.equal(options.schema, true);
    assert.equal(options.feedbackHeight, 0);
    assert.ok(options.height < 380, JSON.stringify(options));
    assert.ok(options.scrollWidth <= options.width, JSON.stringify(options));
    await screenshot('mobile-json-expanded.png');
  });
  await check('all switches, indentation and custom Schema remain usable after disclosure', async () => {
    await setValue('[data-test-id="json-input"]', '{"z":1,"a":2}');
    for (let i = 0; i < 4; i++) {
      const selector = `details [role="switch"]`;
      const checked = await evaluate(inside(`return d.querySelectorAll('${selector}')[${i}].getAttribute('aria-checked');`));
      await evaluate(inside(`d.querySelectorAll('${selector}')[${i}].click();`));
      await waitFor(inside(`return d.querySelectorAll('${selector}')[${i}].getAttribute('aria-checked') !== ${JSON.stringify(checked)};`));
      await evaluate(inside(`d.querySelectorAll('${selector}')[${i}].click();`));
      await waitFor(inside(`return d.querySelectorAll('${selector}')[${i}].getAttribute('aria-checked') === ${JSON.stringify(checked)};`));
    }
    await evaluate(inside(`const el = d.querySelector('details .n-input-number input'); el.focus(); el.select();`));
    await send('Input.insertText', { text: '2' });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitFor(inside(`return d.defaultView.localStorage.getItem('open-service:it-tools:json-prettify:indent-size') === '2';`));
    const formatted = await evaluate(inside(`return d.querySelector('[data-test-id="area-content"]').innerText;`));
    assert.match(formatted, /(?:\n|\{) {2}"a"/);
    await evaluate(inside(`d.querySelector('details .n-base-selection').click();`));
    await waitFor(inside(`return Array.from(d.querySelectorAll('.n-base-select-option')).some(el => /自定义|Custom/.test(el.textContent));`));
    await evaluate(inside(`Array.from(d.querySelectorAll('.n-base-select-option')).find(el => /自定义|Custom/.test(el.textContent)).click();`));
    await waitFor(inside(`return !!d.querySelector('details textarea');`));
    const schema = '{"type":"object","required":["missing"]}';
    await setValue('details textarea', schema);
    await waitFor(inside(`return Array.from(d.querySelectorAll('.n-alert')).some(el => el.textContent.includes('missing'));`));
    await evaluate(inside(`d.querySelector('summary').click();`));
    await waitFor(inside(`return !d.querySelector('details').open;`));
    assert.equal(await evaluate(inside(`return d.querySelector('[data-test-id="json-input"]').value;`)), '{"z":1,"a":2}');
    await evaluate(inside(`d.querySelector('summary').click();`));
    assert.equal(await evaluate(inside(`return d.querySelector('details textarea').value;`)), schema);
  });
  await check('desktop: input remains visible and expanded options keep their compact layout', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${origin}/json-layout-fixture` });
    await waitFor(inside(`return !!d?.querySelector('[data-test-id="json-input"]');`));
    await evaluate(inside('return d.fonts.ready;'));
    const desktop = await evaluate(inside(`return { open: d.querySelector('details').open, inputTop: d.querySelector('[data-test-id="json-input"]').getBoundingClientRect().top, width: frame.clientWidth, scrollWidth: d.documentElement.scrollWidth };`));
    assert.equal(desktop.open, false);
    assert.ok(desktop.inputTop < 300, JSON.stringify(desktop));
    assert.ok(desktop.scrollWidth <= desktop.width);
    await screenshot('desktop-json-collapsed.png');
    await evaluate(inside(`d.querySelector('summary').click();`));
    await waitFor(inside(`return d.querySelector('details').open;`));
    assert.ok(await evaluate(inside(`return d.querySelector('details').getBoundingClientRect().height < 180 && d.documentElement.scrollWidth <= frame.clientWidth;`)));
    await screenshot('desktop-json-expanded.png');
  });
  assert.deepEqual(exceptions, []);
  await writeFile(join(reportDir, 'json-layout-report.json'), JSON.stringify({ passed: true, upstream, mobileGeometry, results }, null, 2));
  console.log(`JSON layout checks passed: ${results.length}`);
} catch (error) {
  await writeFile(join(reportDir, 'json-layout-report.json'), JSON.stringify({ passed: false, results, error: error.stack, exceptions }, null, 2));
  await screenshot('json-layout-failure.png').catch(() => {});
  throw error;
} finally {
  socket.close();
  browser.kill('SIGTERM');
  proxy.closeAllConnections();
  proxy.close();
}
