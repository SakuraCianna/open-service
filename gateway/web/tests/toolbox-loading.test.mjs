import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const project = path.resolve(import.meta.dirname, '../../..');
const browserPath = process.env.CHROME_PATH || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  const pending = new Map(); let next = 0;
  socket.addEventListener('message', ({ data }) => {
    const value = JSON.parse(data);
    if (value.id) { const request = pending.get(value.id); pending.delete(value.id); if (value.error) request?.reject(new Error(value.error.message)); else request?.resolve(value.result); }
  });
  socket.addEventListener('close', () => { for (const request of pending.values()) request.reject(new Error('Browser closed')); pending.clear(); });
  return {
    send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    close() { socket.close(); },
  };
}

test('production toolbox embeds recover and retain input between visits', { timeout: 180000 }, async (t) => {
  assert.ok(browserPath, 'A real Chromium browser is required');
  assert.equal(await realpath(project), project);
  const dist = path.join(project, 'gateway/web/dist');
  const assets = await readdir(path.join(dist, 'assets'));
  assert.ok(assets.some((name) => /^ImageTools-.*\.js$/.test(name)), 'Image tools remain lazy');
  let runtime = project;
  for (const segment of ['target', 'frontend-tests']) {
    runtime = path.join(runtime, segment);
    try { await mkdir(runtime); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    assert.ok((await lstat(runtime)).isDirectory() && !(await lstat(runtime)).isSymbolicLink());
    assert.equal(await realpath(runtime), runtime);
  }
  const profile = await mkdtemp(path.join(runtime, 'toolbox-loading-'));
  const state = { health: 'normal', frame: 'normal', held: new Set(), heldChunk: null, holdImage: false, calls: 0, requests: [] };
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    state.requests.push(pathname);
    const json = (value, code = 200) => { response.writeHead(code, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
    const hold = () => { state.held.add(response); response.on('close', () => state.held.delete(response)); };
    try {
      if (pathname === '/api/auth/me') return json({ id: 1, email: 'loading@example.invalid', storage_dir: 'loading', role: 'user', quota_gb: 50 });
      if (pathname === '/api/drive/files') return json({ scope: 'personal', current_path: '', used_bytes: 0, quota_bytes: 50 * 1024 ** 3, items: [] });
      if (pathname === '/api/drive/shares') return json([]);
      if (pathname === '/api/monitor/snapshot') return json({ timestamp: 0, services: [], active_tasks: [], system: { cpu_brand: 'Test', cpu_cores: 1, cpu_usage_pct: 0, mem_used_bytes: 1, mem_total_bytes: 2, disk_used_bytes: 1, disk_total_bytes: 2, gpu: { available: false } } });
      if (pathname === '/api/toolbox/apps') {
        state.calls++;
        if (state.health === 'normal') return json({ convert: { available: true }, data: { available: true } });
        if (state.health === 'unavailable') return json({ convert: { available: false }, data: { available: false } });
        if (state.health === 'unauthorized') return json({ error: 'Unauthorized' }, 401);
        if (state.health === 'body') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.write('{"convert":'); }
        hold(); return;
      }
      if (pathname === '/toolbox/convert/' || pathname === '/toolbox/data/') {
        if (state.frame === 'error') return json({ error: '工具连接中断，请重试' }, 502);
        if (state.frame === 'pending') { hold(); return; }
        response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        return response.end('<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:16px;font:16px sans-serif}textarea{box-sizing:border-box;max-width:100%;width:100%;height:160px}</style><label>测试输入<textarea aria-label="测试输入"></textarea></label></html>');
      }
      if (pathname.startsWith('/api/')) return json({ error: 'No such isolated endpoint' }, 404);
      if (state.holdImage && /\/ImageTools-.*\.js$/.test(pathname)) await new Promise((resolve) => { state.heldChunk = resolve; response.on('close', resolve); });
      if (response.destroyed) return;
      const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\//, '');
      const file = path.resolve(dist, relative);
      assert.ok(file.startsWith(dist + path.sep)); assert.equal(await realpath(file), file);
      const mime = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.woff2') ? 'font/woff2' : file.endsWith('.html') ? 'text/html' : 'application/octet-stream';
      response.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' }); response.end(await readFile(file));
    } catch { if (!response.headersSent) response.writeHead(404); response.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser; let browserCdp; let page;
  try {
    browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
    const endpoint = await new Promise((resolve, reject) => {
      let text = ''; const timer = setTimeout(() => reject(new Error('Browser did not start')), 15000);
      browser.once('error', (error) => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', (chunk) => { text += chunk; const match = text.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    browserCdp = await connect(endpoint);
    const targets = await (await fetch(new URL(endpoint).origin.replace('ws:', 'http:') + '/json/list')).json();
    page = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    for (const domain of ['Page', 'Network', 'Runtime']) await page.send(`${domain}.enable`);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send('Network.setCacheDisabled', { cacheDisabled: true });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('open-service:locale', 'zh-CN'); } catch {} window.WebSocket=class {static OPEN=1;readyState=1;send(){}close(){}addEventListener(){}removeEventListener(){}};` });
    const evaluate = async (expression) => {
      const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (expression, timeout = 12000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { try { if (await evaluate(expression)) return; } catch {} await pause(70); }
      throw new Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}\nRequests: ${state.requests.join(', ')}`);
    };
    const click = (text, scope = '') => evaluate(`(() => { const button=[...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find(node=>node.textContent.trim()===${JSON.stringify(text)});if(!button)throw new Error('Button missing: '+${JSON.stringify(text)});button.click();})()`);
    const frameDocument = (tool = 'convert') => `document.querySelector('#tool-${tool} iframe').contentDocument`;
    const readyFrame = (tool = 'convert') => waitFor(`!!${frameDocument(tool)}?.querySelector('textarea')`);
    const release = () => { for (const response of state.held) response.destroy(); state.held.clear(); state.holdImage = false; state.heldChunk?.(); state.heldChunk = null; };
    let sequence = 0;
    const freshToolbox = async () => {
      release(); state.requests = [];
      await page.send('Page.navigate', { url: origin + '/?loading-case=' + ++sequence });
      await waitFor(`document.body.innerText.includes('我的网盘')`);
      assert.ok(!state.requests.some((name) => /^\/assets\/ToolboxView-.*\.js$/.test(name)), 'Unused toolbox stays outside the initial bundle');
      await click('工具箱');
      await waitFor(`document.querySelector('#tab-convert')?.getAttribute('aria-selected') === 'true'`);
    };
    await t.test('format conversion is first; visits retain both iframe nodes and input', async () => {
      await freshToolbox(); await readyFrame();
      assert.ok(!state.requests.some((name) => /\/(AudioTools|ImageTools)-.*\.js$/.test(name)), 'Audio and image code wait until selected');
      assert.equal(state.requests.includes('/toolbox/data/'), false, 'Unvisited data iframe must not open');
      await evaluate(`window.__convertFrame=document.querySelector('#tool-convert iframe');${frameDocument()}.querySelector('textarea').value='unsaved conversion input'`);
      await click('数据工具'); await readyFrame('data');
      await evaluate(`window.__dataFrame=document.querySelector('#tool-data iframe');${frameDocument('data')}.querySelector('textarea').value='private JWT input'`);
      const calls = state.calls; await click('格式转换');
      assert.equal(await evaluate(`window.__convertFrame === document.querySelector('#tool-convert iframe') && ${frameDocument()}.querySelector('textarea').value==='unsaved conversion input'`), true);
      await click('数据工具');
      assert.equal(await evaluate(`window.__dataFrame === document.querySelector('#tool-data iframe') && ${frameDocument('data')}.querySelector('textarea').value==='private JWT input'`), true);
      assert.equal(state.calls, calls, 'Visited tabs must not recheck or reload a tool');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      assert.equal(await evaluate(`document.documentElement.scrollWidth <= innerWidth && ${frameDocument('data')}.documentElement.scrollWidth <= document.querySelector('#tool-data iframe').clientWidth`), true, 'Portal and iframe fit a phone');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
      await evaluate(`document.querySelector('#tab-data').focus(); document.querySelector('#tab-data').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}))`);
      assert.equal(await evaluate(`document.activeElement.id==='tab-convert' && document.querySelector('#tab-convert').getAttribute('aria-selected')==='true'`), true);
    });
    for (const health of ['headers', 'body']) await t.test(`${health} health timeout permits a manual retry`, async () => {
      state.health = health; await freshToolbox(); const timeOrigin = await evaluate('performance.timeOrigin');
      await waitFor(`document.querySelector('#tool-convert [role=alert]')?.textContent.includes('连接超时')`, 13000);
      assert.equal(state.requests.includes('/toolbox/convert/'), false, 'No iframe opens before health succeeds');
      assert.equal(await evaluate('performance.timeOrigin'), timeOrigin, 'Health failures must not refresh the portal');
      state.health = 'normal'; await click('重试', '#tool-convert'); await readyFrame();
    });
    for (const [health, message] of [['unavailable', '格式转换暂时不可用'], ['unauthorized', '登录已失效']]) await t.test(`${health} health status is actionable`, async () => {
      state.health = health; await freshToolbox();
      await waitFor(`document.querySelector('#tool-convert [role=alert]')?.textContent.includes(${JSON.stringify(message)})`);
      assert.equal(state.requests.includes('/toolbox/convert/'), false);
      state.health = 'normal'; await click('重试', '#tool-convert'); await readyFrame();
    });
    await t.test('an iframe JSON failure can reopen after recovery', async () => {
      state.frame = 'error'; await freshToolbox();
      await waitFor(`document.querySelector('#tool-convert [role=alert]')?.textContent.includes('工具连接中断')`);
      state.frame = 'normal'; await click('重试', '#tool-convert'); await readyFrame();
      assert.equal(await evaluate(`document.querySelector('#tool-convert [role=alert]')===null`), true);
    });
    await t.test('a slow iframe offers manual reopen and never refreshes itself', async () => {
      state.frame = 'pending'; await freshToolbox(); const timeOrigin = await evaluate('performance.timeOrigin');
      await waitFor(`document.querySelector('#tool-convert [role=status]')?.textContent.includes('重新打开会清空未保存的输入')`, 13000);
      assert.equal(state.requests.filter((name) => name === '/toolbox/convert/').length, 1);
      assert.equal(await evaluate('performance.timeOrigin'), timeOrigin);
      state.frame = 'normal'; await click('重新打开', '#tool-convert'); await readyFrame();
    });
    await t.test('a delayed image module retains format input and offers a bounded loading message', async () => {
      await freshToolbox(); await readyFrame();
      await evaluate(`window.__convertFrame=document.querySelector('#tool-convert iframe');${frameDocument()}.querySelector('textarea').value='retained while image loads'`);
      state.holdImage = true; await click('图片处理');
      await waitFor(`document.querySelector('#tool-image [role=status]')?.textContent.includes('加载时间较长')`, 11000);
      assert.equal(await evaluate(`window.__convertFrame===document.querySelector('#tool-convert iframe') && ${frameDocument()}.querySelector('textarea').value==='retained while image loads'`), true);
      state.holdImage = false; state.heldChunk?.(); state.heldChunk = null;
      await waitFor(`document.querySelector('#tool-image input[type=file]') !== null`);
      await click('音频编辑'); await waitFor(`document.querySelector('#tool-audio [aria-label="选择音频"]') !== null`);
      assert.ok(state.requests.some((name) => /\/AudioTools-.*\.js$/.test(name)));
    });
  } finally {
    for (const response of state.held) response.destroy(); state.holdImage = false; state.heldChunk?.();
    page?.close();
    if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
    if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    const resolved = await realpath(profile);
    assert.ok(path.dirname(resolved) === runtime && path.basename(resolved).startsWith('toolbox-loading-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
