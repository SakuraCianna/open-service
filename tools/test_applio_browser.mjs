// Run in the Docker tools image. Connection details arrive on stdin, not argv.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';

const input = [];
for await (const block of process.stdin) input.push(block);
const settings = JSON.parse(Buffer.concat(input).toString());
const origin = new URL(settings.base).origin;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const report = { ok: false, mode: settings.mode || 'portal', checks: [] };
let token; let browser; let browserCdp; let page; let contextId;

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const pending = new Map(); const listeners = new Map(); let next = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request?.reject(new Error(message.error.message));
      else request?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) request.reject(new Error('Browser connection closed'));
    pending.clear();
  });
  return {
    send(method, params = {}) {
      const id = ++next;
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
    },
    on(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    close() { socket.close(); },
  };
}

try {
  token = settings.token;
  if (!token) {
    const login = await fetch(origin + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: settings.email, password: settings.password }),
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(login.status, 200, 'Integration login must succeed');
    token = (await login.json()).token;
  }
  assert.equal(typeof token, 'string');
  settings.token = undefined;
  settings.password = undefined;
  settings.email = undefined;

  const output = path.resolve(process.env.APPLIO_BROWSER_OUTPUT || '/workspace/target/applio-browser');
  assert.equal(await realpath(path.dirname(output)), path.dirname(output));
  await mkdir(output, { recursive: true });
  assert.equal(await realpath(output), output);
  const profile = await mkdtemp(path.join(output, 'profile-'));
  browser = spawn(process.env.CHROME_PATH || '/usr/local/bin/chromium-test', [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`,
    `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMPDIR: profile, TMP: profile, TEMP: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Chromium did not start')), 15000);
    browser.once('error', (error) => { clearTimeout(timer); reject(error); });
    browser.stderr.on('data', (block) => {
      output += block;
      const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  browserCdp = await connect(endpoint);
  contextId = (await browserCdp.send('Target.createBrowserContext')).browserContextId;
  const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
  const debugging = new URL(endpoint).origin.replace('ws:', 'http:');
  const targets = await (await fetch(debugging + '/json/list')).json();
  page = await connect(targets.find((target) => target.id === targetId).webSocketDebuggerUrl);
  for (const domain of ['Page', 'Network', 'Runtime']) await page.send(domain + '.enable');
  await page.send('Network.setCacheDisabled', { cacheDisabled: true });
  await page.send('Network.setCookie', { name: 'os_session', value: token, url: origin + '/', path: '/',
    secure: origin.startsWith('https:'), httpOnly: true, sameSite: 'Lax' });
  const failures = []; const foreignFonts = [];
  page.on('Network.responseReceived', ({ response }) => {
    const url = new URL(response.url);
    if (response.status >= 400 && url.origin === origin) failures.push({ path: url.pathname, status: response.status });
  });
  page.on('Network.requestWillBeSent', ({ request }) => {
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(request.url)) foreignFonts.push(new URL(request.url).hostname);
  });
  const evaluate = async (expression) => {
    const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = async (expression, timeout = 180000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try { if (await evaluate(expression)) return; } catch { /* A navigation can replace the execution context. */ }
      await pause(200);
    }
    throw new Error('Browser condition timed out: ' + expression);
  };
  const nativeDocument = report.mode === 'native'
    ? 'document'
    : 'document.querySelector(\'iframe[title="Applio Gradio WebUI"]\')?.contentDocument';
  const ready = `(() => {const d=${nativeDocument};return !!d?.querySelector('.gradio-container') && !!d?.querySelector('.applio-page-heading') && d.querySelectorAll('button').length>10;})()`;
  const entry = report.mode === 'native' ? '/applio/gradio/' : '/applio';
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url: origin + entry });
  await waitFor(ready);
  report.checks.push({ name: 'desktop_native_loaded', ok: true });
  await waitFor(`(()=>{const d=${nativeDocument};return d&&[...d.fonts].some(face=>face.family.includes('Google Sans'));})()`, 30000);
  const fonts = await evaluate(`(async()=>{const d=${nativeDocument};const result=[];for(const [family,text] of [['Google Sans','Applio'],['Google Sans Code','123'],['Noto Sans SC','中文']]){const faces=await d.fonts.load('14px "'+family+'"',text);result.push({family,faces:faces.length,loaded:faces.length>0&&faces.every(face=>face.status==='loaded')&&d.fonts.check('14px "'+family+'"',text)});}return result;})()`);
  report.checks.push({ name: 'native_fonts_loaded', fonts });
  assert.ok(fonts.every((font) => font.loaded), 'Native fonts must actually load');
  await page.send('Page.reload', { ignoreCache: true });
  await waitFor(ready);
  report.checks.push({ name: 'entry_reload', ok: true });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await pause(500);
  const layout = await evaluate(`(()=>{const d=${nativeDocument};return {viewport:d.documentElement.clientWidth,width:d.documentElement.scrollWidth};})()`);
  assert.ok(layout.width <= layout.viewport + 2, 'Native UI must fit the mobile frame');
  report.checks.push({ name: 'mobile_width', ...layout });
  assert.equal(foreignFonts.length, 0, 'Fonts must be self hosted');
  const requiredFailures = failures.filter(({ path }) => !path.endsWith('/favicon.ico'));
  assert.deepEqual(requiredFailures, [], 'Core and native resources must not fail');
  report.checks.push({ name: 'resources', failures: requiredFailures.length, onlineFonts: foreignFonts.length });
  report.ok = true;
} catch (error) {
  report.error = error.name + ': ' + error.message;
} finally {
  page?.close();
  if (browserCdp && contextId) await browserCdp.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {});
  if (browserCdp) await browserCdp.send('Browser.close').catch(() => {});
  browserCdp?.close();
  if (browser?.exitCode === null) browser.kill();
  if (token) {
    try {
      const logout = await fetch(origin + '/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) });
      assert.equal(logout.status, 200);
    } catch { report.logoutFailed = true; report.ok = false; }
  }
  console.log(JSON.stringify(report, null, 2));
}
process.exitCode = report.ok ? 0 : 1;
