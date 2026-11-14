import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';

const project = path.resolve(import.meta.dirname, '../../..');
const browserPath = process.env.CHROME_PATH || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const friend = { id: 2, email: 'new-friend-with-a-long-name@example.invalid', storage_dir: 'friend', role: 'user', quota_gb: 50, must_change_password: true };
const existing = { id: 3, email: 'existing@example.invalid', storage_dir: 'existing', role: 'user', quota_gb: 50, must_change_password: false };
const admin = { id: 1, email: 'admin@example.invalid', storage_dir: 'admin', role: 'admin', quota_gb: 200, must_change_password: false };
const legacy = { id: 4, email: 'legacy@example.invalid', storage_dir: 'legacy', role: 'user', quota_gb: 50 };

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  let next = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) return;
    const callback = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) callback?.reject(new Error(message.error.message));
    else callback?.resolve(message.result);
  });
  socket.addEventListener('close', () => { for (const callback of pending.values()) callback.reject(new Error('Browser connection closed')); pending.clear(); });
  return {
    send(method, params = {}) {
      const id = ++next;
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
    },
    close() { socket.close(); },
  };
}

test('initial-password dialog blocks the portal, preserves the current session and isolates accounts', { timeout: 120000 }, async (t) => {
  assert.ok(browserPath, 'A real Chromium browser is required');
  assert.equal(await realpath(project), project);
  const dist = path.join(project, 'gateway/web/dist');
  let runtime = project;
  for (const segment of ['target', 'frontend-tests']) {
    runtime = path.join(runtime, segment);
    try { const meta = await lstat(runtime); assert.ok(meta.isDirectory() && !meta.isSymbolicLink()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await mkdir(runtime); }
    assert.equal(await realpath(runtime), runtime);
  }
  const profile = await mkdtemp(path.join(runtime, 'initial-password-'));
  const state = { users: new Map(), sessions: new Map(), requests: [], failSave: false, holdSave: false, held: [], nextSession: 0, unexpected: [] };
  const monitor = { timestamp: 1, services: [], active_tasks: [], system: { cpu_usage_pct: 0, mem_used_bytes: 0, mem_total_bytes: 1, gpu: { available: false, utilization_pct: 0, vram_used_mib: 0, vram_total_mib: 0 } } };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://isolated.invalid');
    const json = (value, status = 200, headers = {}) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); response.end(JSON.stringify(value)); };
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      const session = request.headers.cookie?.match(/(?:^|;\s*)fixture_session=([^;]+)/)?.[1];
      const userId = state.sessions.get(session);
      const user = state.users.get(userId);
      if (url.pathname.startsWith('/api/')) state.requests.push({ path: url.pathname, method: request.method, body, session, userId });
      if (url.pathname === '/api/auth/me') return json(user || { error: 'Sign in first' }, user ? 200 : 401);
      if (url.pathname === '/api/auth/login') {
        const profile = [...state.users.values()].find((item) => item.email === body.email);
        assert.ok(profile, 'Only isolated fixture users may sign in');
        const token = `fixture-${++state.nextSession}`;
        state.sessions.set(token, profile.id);
        return json({ user: profile }, 200, { 'Set-Cookie': `fixture_session=${token}; Path=/; HttpOnly; SameSite=Lax` });
      }
      if (url.pathname === '/api/auth/logout') {
        state.sessions.delete(session);
        return json({ ok: true }, 200, { 'Set-Cookie': 'fixture_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
      }
      if (url.pathname === '/api/auth/initial-password') {
        assert.ok(user?.must_change_password);
        assert.deepEqual(Object.keys(body), ['new_password']);
        assert.ok(body.new_password.trim().length >= 6 && body.new_password.trim() !== '123456');
        if (state.failSave) return json({ error: 'The password could not be saved right now.' }, 503);
        const complete = () => {
          const updated = { ...state.users.get(user.id), must_change_password: false };
          state.users.set(user.id, updated);
          if (!response.destroyed) json({ user: updated });
        };
        if (state.holdSave) { state.held.push({ response, complete }); return; }
        complete(); return;
      }
      if (url.pathname === '/api/monitor/snapshot') return json(monitor);
      if (url.pathname === '/api/drive/shares' || url.pathname === '/api/admin/users' || url.pathname === '/api/downloader/tasks') return json([]);
      if (url.pathname === '/api/drive/files') return json({ scope: url.searchParams.get('scope'), current_path: url.searchParams.get('path') || '', used_bytes: 0, quota_bytes: 50 * 1024 ** 3, items: [{ name: `welcome-${user.storage_dir}.txt`, rel_path: `welcome-${user.storage_dir}.txt`, size: 1, is_dir: false, modified_at: 1 }] });
      if (url.pathname.startsWith('/api/')) { state.unexpected.push(url.pathname); return json({ error: 'Unexpected isolated endpoint' }, 404); }
      if (url.pathname === '/favicon.ico') { response.writeHead(204); response.end(); return; }
      const file = path.resolve(dist, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\//, ''));
      assert.ok(file.startsWith(dist + path.sep));
      assert.equal(await realpath(file), file);
      const type = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.html') ? 'text/html' : file.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream';
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); response.end(await readFile(file));
    } catch (error) { if (!response.headersSent) json({ error: error.message }, 500); else response.destroy(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser; let browserCdp; let page;
  try {
    browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
    const endpoint = await new Promise((resolve, reject) => {
      let text = ''; const timer = setTimeout(() => reject(new Error('Browser did not start')), 15000);
      browser.once('error', (error) => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', (chunk) => { text += chunk; const match = text.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    browserCdp = await connect(endpoint);
    const targets = await (await fetch(new URL(endpoint).origin.replace('ws:', 'http:') + '/json/list')).json();
    page = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await page.send('Page.enable'); await page.send('Runtime.enable'); await page.send('Network.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','zh-CN');window.WebSocket=class{static OPEN=1;readyState=1;send(){}close(){}addEventListener(){}removeEventListener(){}};` });
    const evaluate = async (expression) => {
      const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (expression, timeout = 10000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { try { if (await evaluate(expression)) return; } catch {} await pause(60); }
      throw new Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText.slice(0,5000)')}`);
    };
    const click = (selector) => evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node)throw Error('Missing element');node.focus();node.click()})()`);
    const input = (selector, value) => evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(value)});node.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    const key = async (value, modifiers = 0) => {
      const params = { key: value, code: value, windowsVirtualKeyCode: { Escape: 27, Tab: 9 }[value], modifiers };
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    };
    const dialog = '[data-testid="first-password-dialog"]';
    const newInput = `${dialog} input[name="new_password"]`;
    const confirmInput = `${dialog} input[name="confirm_password"]`;
    const submit = () => evaluate(`document.querySelector('${dialog} form').requestSubmit()`);
    const login = async (profile) => {
      await input('input[type="email"]', profile.email); await input('input[type="password"]', '123456');
      await evaluate('document.querySelector("input[type=password]").form.requestSubmit()');
      await waitFor(profile.must_change_password ? `document.querySelector('${dialog}')!==null` : `document.body.innerText.includes('welcome-${profile.storage_dir}.txt')`);
    };
    const reload = async () => {
      const previous = await evaluate('performance.timeOrigin');
      await page.send('Page.reload', { ignoreCache: true });
      await waitFor(`performance.timeOrigin!==${previous}&&document.readyState==='complete'`);
    };
    const fresh = async () => {
      for (const held of state.held) held.response.destroy();
      state.held = []; state.failSave = false; state.holdSave = false;
      state.users = new Map([friend, existing, admin, legacy].map((profile) => [profile.id, { ...profile }]));
      state.sessions.clear(); state.requests = []; state.unexpected = [];
      await page.send('Network.clearBrowserCookies');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
      const previous = await evaluate('performance.timeOrigin');
      await page.send('Page.navigate', { url: origin });
      await waitFor(`performance.timeOrigin!==${previous}&&document.querySelector('input[type=email]')!==null`);
    };
    const saves = () => state.requests.filter((request) => request.path === '/api/auth/initial-password');

    await t.test('new friends must choose a password after login and refresh; Escape and the backdrop cannot skip it', async () => {
      await fresh(); await login(friend);
      assert.equal(await evaluate(`document.activeElement.name`), 'new_password');
      assert.equal(await evaluate(`document.querySelector('main')===null`), true);
      await key('Escape'); await evaluate(`document.querySelector('${dialog}').parentElement.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`);
      assert.equal(await evaluate(`document.querySelector('${dialog}')!==null`), true);
      await evaluate(`document.querySelector('${dialog} button').focus()`); await key('Tab', 8);
      assert.equal(await evaluate(`document.activeElement.type`), 'submit');
      await key('Tab'); assert.equal(await evaluate(`document.activeElement===document.querySelector('${dialog} button')`), true);
      assert.equal(state.requests.some((request) => request.path.startsWith('/api/drive/') || request.path.startsWith('/api/monitor/') || request.path.startsWith('/api/downloader/')), false);
      await reload(); await waitFor(`document.querySelector('${dialog}')!==null`);
      assert.equal(await evaluate(`document.querySelector('${newInput}').value`), '');
      assert.equal(state.requests.filter((request) => request.path === '/api/auth/login').length, 1);
    });

    await t.test('simple password checks send no requests; errors retain fields and bilingual layout fits 314px', async () => {
      await fresh(); await login(friend);
      for (const [password, confirmation, text] of [['12345', '12345', '6'], [' 123456 ', ' 123456 ', '123456'], ['new-password', 'different', '不一致']]) {
        await input(newInput, password); await input(confirmInput, confirmation); await submit();
        await waitFor(`document.querySelector('${dialog} [role=alert]')?.textContent.includes(${JSON.stringify(text)})`);
      }
      assert.equal(saves().length, 0);
      await input(newInput, 'personal-test-password'); await input(confirmInput, 'personal-test-password');
      state.failSave = true; await submit();
      await waitFor(`document.querySelector('${dialog} [role=alert]')?.textContent.includes('could not be saved')`);
      assert.equal(saves().length, 1);
      assert.deepEqual(await evaluate(`[document.querySelector('${newInput}').value,document.querySelector('${confirmInput}').value]`), ['personal-test-password', 'personal-test-password']);
      await click(`${dialog} button[lang=en]`); await waitFor(`document.querySelector('${dialog} h2')?.textContent==='Set your password'`);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true });
      assert.equal(await evaluate(`(()=>{const panel=document.querySelector('${dialog}');const rect=panel.getBoundingClientRect();return document.documentElement.scrollWidth<=innerWidth&&rect.left>=0&&rect.right<=innerWidth&&panel.scrollWidth<=panel.clientWidth})()`), true);
      assert.equal(await evaluate(`document.querySelector('${confirmInput}').value`), 'personal-test-password');
      await click(`${dialog} button[lang="zh-CN"]`); await waitFor(`document.querySelector('${dialog} h2')?.textContent==='设置新密码'`);
    });

    await t.test('saving keeps the same cookie session and does not return after refresh', async () => {
      await fresh(); await login(friend);
      const token = [...state.sessions.keys()][0];
      await input(newInput, 'friend-new-password'); await input(confirmInput, 'friend-new-password'); await submit();
      await waitFor(`document.querySelector('${dialog}')===null&&document.body.innerText.includes('welcome-friend.txt')`);
      assert.equal(saves().length, 1); assert.equal(saves()[0].session, token);
      assert.equal(state.sessions.get(token), friend.id);
      assert.equal((await evaluate(`fetch('/api/auth/me').then(response=>response.json())`)).must_change_password, false);
      assert.equal(state.requests.filter((request) => request.path === '/api/auth/login').length, 1);
      assert.equal(state.requests.some((request) => request.path.includes('send-code') || request.path.includes('reset-password')), false);
      await reload(); await waitFor(`document.body.innerText.includes('welcome-friend.txt')`);
      assert.equal(await evaluate(`document.querySelector('${dialog}')===null`), true);
      assert.equal(state.requests.filter((request) => request.path === '/api/auth/me').at(-1).session, token);
    });

    await t.test('existing users, admins and responses without the optional flag open the portal directly', async () => {
      for (const profile of [existing, admin, legacy]) {
        await fresh(); await login(profile);
        assert.equal(await evaluate(`document.querySelector('${dialog}')===null`), true);
        assert.equal(saves().length, 0);
      }
    });

    await t.test('explicit sign-out clears password input before another account signs in', async () => {
      await fresh(); await login(friend);
      await input(newInput, 'do-not-carry-to-next-account'); await input(confirmInput, 'do-not-carry-to-next-account');
      await click(`${dialog} form button[type=button]`);
      await waitFor('document.querySelector("input[type=email]")!==null');
      assert.equal(await evaluate('document.querySelector("input[type=password]").value'), '');
      assert.equal(await evaluate(`document.querySelector('${dialog}')===null`), true);
      await login(existing);
      assert.equal(await evaluate(`!document.body.innerText.includes(${JSON.stringify(friend.email)})&&document.querySelector('${dialog}')===null`), true);
      assert.equal(saves().length, 0);
    });

    await t.test('duplicate submits are blocked and an old response cannot replace the next account after a reload', async () => {
      await fresh(); await login(friend); state.holdSave = true;
      await input(newInput, 'delayed-fixture-password'); await input(confirmInput, 'delayed-fixture-password'); await submit();
      await waitFor(`document.querySelector('${dialog}').getAttribute('aria-busy')==='true'`);
      await evaluate(`document.querySelector('${dialog} form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
      await pause(100);
      assert.equal(saves().length, 1);
      assert.equal(await evaluate(`document.querySelector('${newInput}').disabled&&document.querySelector('${dialog} button[type=submit]').disabled`), true);
      await reload(); await waitFor(`document.querySelector('${dialog}')!==null`);
      assert.equal(await evaluate(`document.querySelector('${newInput}').value`), '');
      await click(`${dialog} form button[type=button]`); await waitFor('document.querySelector("input[type=email]")!==null');
      await login(existing);
      for (const held of state.held) held.complete();
      await pause(100);
      assert.equal(await evaluate(`document.querySelector('${dialog}')===null&&document.body.innerText.includes('welcome-existing.txt')&&!document.body.innerText.includes(${JSON.stringify(friend.email)})`), true);
      assert.equal((await evaluate(`fetch('/api/auth/me').then(response=>response.json())`)).id, existing.id);
      assert.equal(state.unexpected.length, 0);
    });
  } finally {
    for (const held of state.held) held.response.destroy();
    page?.close();
    if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
    if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    const resolved = await realpath(profile);
    assert.ok(path.dirname(resolved) === runtime && path.basename(resolved).startsWith('initial-password-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
