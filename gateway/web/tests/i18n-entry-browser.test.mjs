import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const project = path.resolve(import.meta.dirname, '../../..');
const chrome = process.env.CHROME_PATH || '/usr/bin/chromium';
async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  let next = 0; const pending = new Map(); const listeners = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const item = pending.get(message.id); pending.delete(message.id);
      if (message.error) item?.reject(new Error(message.error.message)); else item?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => { for (const item of pending.values()) item.reject(new Error('Browser closed')); pending.clear(); });
  return {
    send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    on(method, listener) { listeners.set(method, [...(listeners.get(method) || []), listener]); },
    close() { socket.close(); },
  };
}

test('English/Chinese auth and public shares share preferences without resetting inputs or requests', { timeout: 120000 }, async () => {
  assert.ok(existsSync(chrome));
  assert.equal(await realpath(project), project);
  const output = path.join(project, 'target/frontend-i18n-entry');
  await mkdir(output, { recursive: true }); assert.equal(await realpath(output), output);
  const profile = await mkdtemp(path.join(output, 'profile-'));
  const catalog = JSON.parse(await readFile(path.join(project, 'shared/i18n/messages.json'), 'utf8'));
  const counts = { share: 0, expired: 0, mail: 0 };
  const unexpected = []; const external = []; const exceptions = [];
  const server = await createServer({
    configFile: false, root: path.join(project, 'gateway/web'), cacheDir: path.join(profile, 'vite-cache'),
    plugins: [{
      name: 'isolated-i18n-api',
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          const url = new URL(request.url, 'http://isolated.invalid');
          if (!url.pathname.startsWith('/api/')) return next();
          response.setHeader('Content-Type', 'application/json');
          let body;
          if (url.pathname === '/api/auth/me') { response.statusCode = 401; body = { error: '未登录', code: 'auth.required', params: {} }; }
          else if (url.pathname === '/api/auth/login') { response.statusCode = 401; body = { error: catalog['auth.credentials_invalid']['zh-CN'], code: 'auth.credentials_invalid', params: {} }; }
          else if (url.pathname === '/api/public/share/fixture/info') {
            counts.share++;
            body = { token: 'fixture', filename: 'i18n测试.txt', owner_email: 'share@example.invalid', file_size: 123, file_sha256: 'a'.repeat(64), download_count: 2, expires_at: Math.floor(Date.now() / 1000) + 86400 };
          } else if (url.pathname === '/api/public/share/expired/info') {
            counts.expired++; response.statusCode = 410;
            body = { error: catalog['share.expired']['zh-CN'], code: 'share.expired', params: {} };
          } else {
            if (url.pathname.includes('send-code')) counts.mail++;
            unexpected.push(url.pathname); response.statusCode = 404; body = { error: 'Unmocked endpoint' };
          }
          request.resume(); response.end(JSON.stringify(body));
        });
      },
    }, react(), tailwindcss()],
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  });
  let browser, control; const pages = [];
  try {
    await server.listen();
    const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
    browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-breakpad', '--disable-crash-reporter', '--disable-component-update', '--lang=en-US',
      '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--user-data-dir=' + profile, '--disk-cache-dir=' + path.join(profile, 'cache'),
      '--crash-dumps-dir=' + path.join(profile, 'crashes'), '--window-size=1360,900', 'about:blank'],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: profile, TMPDIR: profile, TMP: profile, TEMP: profile } });
    const debug = await new Promise((resolve, reject) => {
      let log = ''; const timer = setTimeout(() => reject(new Error('Browser startup timeout')), 15000);
      browser.once('error', (error) => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', (chunk) => { log += chunk.toString(); const match = log.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    control = await connect(debug);
    const debuggingOrigin = new URL(debug).origin.replace('ws:', 'http:');
    async function newPage(route) {
      const { targetId } = await control.send('Target.createTarget', { url: 'about:blank' });
      const targets = await (await fetch(debuggingOrigin + '/json/list')).json();
      const page = await connect(targets.find((target) => target.id === targetId).webSocketDebuggerUrl);
      pages.push(page); await page.send('Runtime.enable'); await page.send('Page.enable'); await page.send('Network.enable');
      page.on('Runtime.exceptionThrown', (event) => exceptions.push(event.exceptionDetails.exception?.description || event.exceptionDetails.text));
      page.on('Network.requestWillBeSent', ({ request }) => { if (/^https?:/.test(request.url) && !request.url.startsWith(origin + '/')) external.push(request.url); });
      page.evaluate = async (expression) => {
        const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      };
      page.wait = async (expression) => {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) { if (await page.evaluate(expression)) return; await pause(80); }
        throw new Error('Timed out: ' + expression + '\n' + await page.evaluate('document.body.innerText'));
      };
      page.click = (text) => page.evaluate('(() => {const button=[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===' + JSON.stringify(text) + ');if(!button)throw Error("Button missing");button.click()})()');
      await page.send('Page.navigate', { url: origin + route });
      return page;
    }
    const auth = await newPage('/');
    await auth.wait('document.querySelector("input[type=password]") && document.documentElement.lang==="en"');
    await auth.evaluate('(() => {const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;for(const [type,value] of [["email","locale@example.invalid"],["password","SyntheticPassword1!"]]){const input=document.querySelector("input[type="+type+"]");setter.call(input,value);input.dispatchEvent(new Event("input",{bubbles:true}))}window.__emailField=document.querySelector("input[type=email]");document.querySelector("form").requestSubmit()})()');
    await auth.wait('document.body.innerText.includes(' + JSON.stringify(catalog['auth.credentials_invalid'].en) + ')');
    await auth.click('中文');
    await auth.wait('document.body.innerText.includes(' + JSON.stringify(catalog['auth.credentials_invalid']['zh-CN']) + ')');
    assert.equal(await auth.evaluate('document.querySelector("input[type=email]")===window.__emailField && window.__emailField.value==="locale@example.invalid" && document.querySelector("input[type=password]").value==="SyntheticPassword1!"'), true);
    const originTime = await auth.evaluate('performance.timeOrigin');
    const share = await newPage('/s/fixture');
    await share.wait('document.body.innerText.includes("i18n测试.txt") && document.documentElement.lang==="zh-CN"');
    await pause(150);
    const initialShareRequests = counts.share;
    const downloadUrl = await share.evaluate('document.querySelector("a[download]").href');
    await share.click('English');
    await auth.wait('document.documentElement.lang==="en"');
    await share.wait('document.body.innerText.includes("Shared file") && document.body.innerText.includes("2 downloads")');
    assert.equal(await auth.evaluate('performance.timeOrigin'), originTime);
    assert.equal(await auth.evaluate('document.querySelector("input[type=email]")===window.__emailField'), true);
    assert.equal(await share.evaluate('document.querySelector("a[download]").href'), downloadUrl);
    const expired = await newPage('/s/expired');
    await expired.wait('document.body.innerText.includes(' + JSON.stringify(catalog['share.expired'].en) + ')');
    await pause(150);
    const expectedRequests = { share: initialShareRequests, expired: counts.expired, mail: 0 };
    await auth.click('中文');
    await share.wait('document.documentElement.lang==="zh-CN" && document.body.innerText.includes("文件分享")');
    await expired.wait('document.body.innerText.includes(' + JSON.stringify(catalog['share.expired']['zh-CN']) + ')');
    assert.deepEqual(counts, expectedRequests, 'Language changes must not refetch the share or send email');
    await auth.click('English');
    for (const [name, page] of [['auth', auth], ['share', share]]) {
      for (const [size, width, height] of [['desktop', 1360, 900], ['mobile', 320, 780]]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: size === 'mobile' });
        await page.wait('document.documentElement.lang==="en"');
        await page.wait('document.querySelector("button[lang=en][aria-pressed=true]") !== null');
        assert.equal(await page.evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
        if (name === 'auth' && size === 'mobile') assert.equal(await page.evaluate('document.querySelector("button[type=submit]").getBoundingClientRect().height<=44'), true, 'The primary sign-in button stays on one line');
        assert.equal(await page.evaluate('/@open-service\\/message:|text_[a-f0-9]{10}/.test(document.body.innerText)'), false);
        const screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        await writeFile(path.join(output, name + '-en-' + size + '.png'), Buffer.from(screenshot.data, 'base64'));
      }
    }
    const cookies = (await auth.send('Network.getCookies')).cookies;
    const localeCookie = cookies.find((cookie) => cookie.name === 'os_locale');
    assert.equal(localeCookie.value, 'en'); assert.equal(localeCookie.sameSite, 'Lax'); assert.equal(localeCookie.path, '/'); assert.equal(localeCookie.httpOnly, false);
    await auth.evaluate('localStorage.setItem("open-service:locale","zh-CN");document.cookie="os_locale=en; Path=/; SameSite=Lax"');
    await auth.send('Page.reload'); await auth.wait('document.querySelector("input[type=password]") && document.documentElement.lang==="zh-CN"');
    await auth.evaluate('localStorage.setItem("open-service:locale","fr");document.cookie="os_locale=en; Path=/; SameSite=Lax"');
    await auth.send('Page.reload'); await auth.wait('document.querySelector("input[type=password]") && document.documentElement.lang==="en"');
    assert.equal(await auth.evaluate('localStorage.getItem("open-service:locale")'), 'en');
    assert.deepEqual(unexpected, []); assert.deepEqual(external, []); assert.deepEqual(exceptions, []);
    await writeFile(path.join(output, 'report.json'), JSON.stringify({ ok: true, real_chromium: true, isolated_mock_api: true, preference_order: true, cross_window_storage: true, auth_input_identity: true, existing_error_retranslated: true, share_requests_unchanged: true, desktop_and_320px: true, no_external_requests: true, counts }, null, 2));
  } catch (error) {
    console.error('ENTRY_VALIDATION_FAILURE', error.stack);
    throw error;
  } finally {
    const closed = browser && browser.exitCode === null ? once(browser, 'exit') : Promise.resolve();
    if (control) { await control.send('Browser.close').catch(() => {}); control.close(); }
    for (const page of pages) page.close();
    if (browser && browser.exitCode === null) browser.kill();
    await Promise.race([closed, pause(5000)]);
    await server.close(); await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
});
