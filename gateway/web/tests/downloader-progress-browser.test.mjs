import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const project = path.resolve(import.meta.dirname, '../../..');
const web = path.join(project, 'gateway/web');
const browserPath = process.env.CHROME_PATH || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const owner = 'download-owner@example.invalid';
function task(id, patch = {}) {
  return { id, user_email: owner, url: `https://media.example.invalid/${id}.mp3`, format_mode: 'audio_original',
    target_folder: 'downloads', status: 'running', phase: 'downloading', progress_percent: 50,
    downloaded_bytes: 1048576, total_bytes: 2097152, speed_bytes_per_sec: 262144, eta_seconds: 4,
    cancellable: true, progress_msg: 'Downloading', output_file: null, created_at: 1, ...patch };
}
async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  let next = 0; const pending = new Map(); const listeners = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const request = pending.get(message.id); pending.delete(message.id);
      message.error ? request?.reject(Error(message.error.message)) : request?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => { for (const request of pending.values()) request.reject(Error('Browser connection closed')); pending.clear(); });
  return {
    send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    on(method, handler) { listeners.set(method, [...(listeners.get(method) || []), handler]); },
    close() { socket.close(); },
  };
}

test('download progress, cancellation and account isolation work in Chromium', { timeout: 90000 }, async t => {
  assert.ok(browserPath, 'Use the Docker Chromium runtime');
  assert.equal(await realpath(project), project);
  let runtime = project;
  for (const part of ['target', 'frontend-tests']) {
    runtime = path.join(runtime, part);
    try { const meta = await lstat(runtime); assert.ok(meta.isDirectory() && !meta.isSymbolicLink()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await mkdir(runtime); }
    assert.equal(await realpath(runtime), runtime);
  }
  const profile = await mkdtemp(path.join(runtime, 'downloader-'));
  const environment = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(key => [key, process.env[key]]));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = profile;
  const fixturePath = path.join(web, '__download_fixture__.tsx');
  const fixture = `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{DownloaderView}from'/src/components/DownloaderView';import{useDownloadTasks}from'/src/hooks/useDownloadTasks';import{changeLocale,displayMessage}from'/src/i18n';import'/src/index.css';
    window.__notices=[];window.__actions=[];window.__locale=changeLocale;
    function Owned({email}){const controller=useDownloadTasks({accountKey:email,userEmail:email,notify:(type,text)=>window.__notices.push({type,text:displayMessage(text)})});return <DownloaderView userEmail={email} controller={controller} onOpenDriveFolder={path=>window.__actions.push(path)} onUseUVR={path=>window.__actions.push(path)} onWatchVideo={path=>window.__actions.push(path)}/>};function Fixture(){const[email,setEmail]=useState(${JSON.stringify(owner)});const[visible,setVisible]=useState(true);window.__owner=setEmail;window.__visible=setVisible;return <main>{visible&&<Owned email={email}/>}</main>};createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);`;
  let delayedCancelResponse;
  const server = await createServer({ configFile: false, root: web, plugins: [react(), tailwindcss(), {
    name: 'download-progress-fixture',
    resolveId(id) { if (id === '/__download_fixture__.tsx') return fixturePath; },
    load(id) { if (id === fixturePath) return fixture; },
    configureServer(vite) { vite.middlewares.use(async (request, response, next) => {
      if (request.url === '/api/downloader/tasks/body-race' && request.method === 'DELETE') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.flushHeaders();
        delayedCancelResponse = response;
        return;
      }
      if (request.url !== '/__download-progress') return next();
      response.setHeader('Content-Type', 'text/html');
      response.end(await vite.transformIndexHtml('/__download-progress', '<!doctype html><html><body><div id="root"></div><script type="module" src="/__download_fixture__.tsx"></script></body></html>'));
    }); },
  }], cacheDir: path.join(profile, 'vite'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  let browser, browserCdp, page;
  let tasks = [task('known'), task('unknown', { total_bytes: null, progress_percent: null, eta_seconds: null }),
    task('processing', { phase: 'processing', progress_percent: 100 }), task('saving', { phase: 'saving', cancellable: false }),
    task('queued', { status: 'queued', phase: 'queued' }), task('cancelled', { status: 'cancelled', phase: 'cancelled', cancellable: false }),
    task('completed', { status: 'completed', phase: 'completed', cancellable: false, output_file: 'downloads/saved.mp3',
      progress_code: 'download.saved', progress_params: { path: 'downloads/saved.mp3' } }),
    task('foreign', { user_email: 'other@example.invalid', cancellable: false }),
    task('legacy', { phase: undefined, cancellable: undefined })];
  let holdLists = false, holdDeletes = false, deleteFailure = 0;
  const heldLists = [], heldDeletes = [], calls = [], errors = [], external = [];
  try {
    await server.listen(); const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--mute-audio', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, 'about:blank'],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMP: profile, TEMP: profile, TMPDIR: profile } });
    const endpoint = await new Promise((resolve, reject) => {
      let output = ''; const timer = setTimeout(() => reject(Error('Chromium startup timed out')), 15000);
      browser.once('error', error => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', data => { output += data; const found = output.match(/DevTools listening on (ws:\/\/\S+)/); if (found) { clearTimeout(timer); resolve(found[1]); } });
    });
    browserCdp = await connect(endpoint);
    const targets = await (await fetch(new URL(endpoint).origin.replace('ws:', 'http:') + '/json/list')).json();
    page = await connect(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
    await page.send('Page.enable'); await page.send('Runtime.enable'); await page.send('Network.enable');
    page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
    const fulfill = async (requestId, body, status = 200) => {
      try { await page.send('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') }); }
      catch (error) { if (!/Invalid InterceptionId|Invalid state|No resource|Browser connection closed/.test(error.message)) errors.push(error.message); }
    };
    page.on('Fetch.requestPaused', event => { void (async () => {
      const { requestId, request } = event; const url = new URL(request.url);
      if (url.origin !== origin) { external.push(request.url); await page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); return; }
      if (!url.pathname.startsWith('/api/')) { await page.send('Fetch.continueRequest', { requestId }); return; }
      calls.push({ path: url.pathname, method: request.method, at: Date.now() });
      if (url.pathname === '/api/downloader/tasks' && request.method === 'GET') {
        if (holdLists) { heldLists.push({ requestId, tasks: structuredClone(tasks) }); return; }
        return fulfill(requestId, tasks);
      }
      if (url.pathname.startsWith('/api/downloader/tasks/') && request.method === 'DELETE') {
        const id = decodeURIComponent(url.pathname.split('/').pop());
        if (id === 'body-race') return page.send('Fetch.continueRequest', { requestId });
        if (holdDeletes) { heldDeletes.push({ requestId, id }); return; }
        if (deleteFailure) { const status = deleteFailure; deleteFailure = 0; return fulfill(requestId, { error: 'Cancellation fixture failure' }, status); }
        tasks = tasks.map(item => item.id === id ? { ...item, status: 'cancelled', phase: 'cancelled', cancellable: false } : item);
        return fulfill(requestId, tasks.find(item => item.id === id));
      }
      throw Error(`Unexpected download request ${request.method} ${url.pathname}`);
    })().catch(error => errors.push(error.message)); });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','zh-CN');window.__ignoreAbort=false;const originalFetch=window.fetch;window.fetch=(input,init)=>originalFetch(input,window.__ignoreAbort&&String(input).startsWith('/api/downloader/tasks')?{...init,signal:undefined}:init);` });
    const evaluate = async expression => { const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result.value; };
    const waitFor = async (expression, timeout = 15000) => { for (const end = Date.now() + timeout; Date.now() < end;) { if (await evaluate(expression)) return; await pause(40); } throw Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`); };
    const row = id => `document.querySelector('[data-download-id="${id}"]')`;
    const cancel = id => evaluate(`${row(id)}.querySelector('[data-testid="download-cancel"]').click()`);
    const refresh = async () => { await evaluate(`document.querySelector('button:has(svg.lucide-refresh-cw)').click()`); };
    const waitHeld = async (list, count = 1) => { for (const end = Date.now() + 15000; list.length < count && Date.now() < end;) await pause(40); assert.ok(list.length >= count); };
    await page.send('Page.navigate', { url: origin + '/__download-progress' });
    await waitFor(`${row('known')}?.querySelector('[role="progressbar"]')!=null`);

    await t.test('known progress updates, unknown sizes stay indeterminate and processing is not completed', async () => {
      assert.equal(await evaluate(`${row('known')}.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')`), '50');
      assert.equal(await evaluate(`${row('unknown')}.querySelector('[role="progressbar"]').hasAttribute('aria-valuenow')`), false);
      assert.equal(await evaluate(`${row('unknown')}.innerText.includes('%')`), false);
      assert.equal(await evaluate(`${row('processing')}.querySelector('[role="progressbar"]')===null`), true);
      assert.match(await evaluate(`${row('processing')}.innerText`), /正在处理/);
      for (const id of ['saving', 'completed', 'cancelled', 'foreign', 'legacy']) assert.equal(await evaluate(`${row(id)}.querySelector('[data-testid="download-cancel"]')===null`), true);
      holdLists = true; await waitHeld(heldLists); const count = heldLists.length;
      await pause(2200); assert.equal(heldLists.length, count, 'A slow response must not be aborted or duplicated by polling');
      tasks = tasks.map(item => item.id === 'known' ? { ...item, progress_percent: 75, downloaded_bytes: 1572864, eta_seconds: 2 } : item);
      holdLists = false; await fulfill(heldLists.shift().requestId, tasks);
      await waitFor(`${row('known')}.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')==='75'`);
      assert.ok(calls.filter(call => call.method === 'GET').slice(0, 3).every((call, index, list) => !index || call.at - list[index - 1].at < 2000));
    });

    await t.test('both languages preserve input and a 314px progress layout fits without overflow', async () => {
      await evaluate(`(()=>{const node=document.querySelector('input[type="url"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,'https://draft.example.invalid/audio');node.dispatchEvent(new Event('input',{bubbles:true}))})()`);
      for (const [locale, width] of [['zh-CN', 314], ['zh-CN', 1360], ['en', 314], ['en', 1360]]) {
        await evaluate(`window.__locale(${JSON.stringify(locale)})`);
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.equal(await evaluate(`document.querySelector('input[type="url"]').value`), 'https://draft.example.invalid/audio');
        assert.equal(await evaluate(`document.documentElement.scrollWidth<=${width}`), true);
        assert.equal(await evaluate(`${row('known')}.querySelector('[role="progressbar"]').getAttribute('aria-label')`), locale === 'en' ? 'Download progress' : '下载进度');
        const metrics = await page.send('Page.getLayoutMetrics');
        const screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.ceil(metrics.cssContentSize.height), scale: 1 } });
        await writeFile(path.join(runtime, `downloader-progress-${locale}-${width}.png`), Buffer.from(screenshot.data, 'base64'));
      }
      await evaluate(`window.__locale('zh-CN')`);
    });

    await t.test('cancel is single-flight and stale GET responses cannot restore a running task', async () => {
      await evaluate('window.__ignoreAbort=true'); holdLists = true; holdDeletes = true;
      await refresh(); await waitHeld(heldLists); const stale = heldLists.shift();
      await cancel('known'); await waitHeld(heldDeletes);
      assert.equal(await evaluate(`${row('known')}.querySelector('[data-testid="download-cancel"]').disabled`), true);
      await cancel('known'); assert.equal(heldDeletes.length, 1);
      tasks = tasks.map(item => item.id === 'known' ? { ...item, status: 'cancelling', phase: 'cancelling', cancellable: false } : item);
      const deleting = heldDeletes.shift(); await fulfill(deleting.requestId, tasks.find(item => item.id === deleting.id));
      await waitFor(`${row('known')}.dataset.downloadPhase==='cancelling'`); await waitHeld(heldLists);
      await fulfill(stale.requestId, stale.tasks); await pause(100);
      assert.equal(await evaluate(`${row('known')}.dataset.downloadPhase`), 'cancelling');
      tasks = tasks.map(item => item.id === 'known' ? { ...item, status: 'cancelled', phase: 'cancelled' } : item);
      holdLists = false; holdDeletes = false;
      await fulfill(heldLists.shift().requestId, tasks);
      await waitFor(`${row('known')}.dataset.downloadPhase==='cancelled'`);
      assert.equal(await evaluate(`${row('known')}.querySelector('[data-testid="download-cancel"]')===null`), true);
    });

    await t.test('a failed cancellation can be retried and a saving race refreshes the authoritative phase', async () => {
      tasks = [task('retry')]; await refresh(); await waitFor(`${row('retry')}!==null`);
      deleteFailure = 500; await cancel('retry');
      await waitFor(`window.__notices.some(notice=>notice.type==='err')&&${row('retry')}.querySelector('[data-testid="download-cancel"]')?.disabled===false`);
      await cancel('retry'); await waitFor(`${row('retry')}.dataset.downloadPhase==='cancelled'`);
      tasks = [task('race')]; await refresh(); await waitFor(`${row('race')}!==null`);
      deleteFailure = 409; tasks = [task('race', { phase: 'saving', cancellable: false })];
      await cancel('race'); await waitFor(`${row('race')}.dataset.downloadPhase==='saving'`);
      assert.equal(await evaluate(`${row('race')}.querySelector('[data-testid="download-cancel"]')===null`), true);
    });

    await t.test('a late cancellation body cannot replace a terminal state received by polling', async () => {
      tasks = [task('body-race')]; await refresh(); await waitFor(`${row('body-race')}!==null`);
      await cancel('body-race');
      for (const end = Date.now() + 10000; !delayedCancelResponse && Date.now() < end;) await pause(30);
      assert.ok(delayedCancelResponse, 'The real DELETE response has sent headers but not its JSON body');
      tasks = [task('body-race', { status: 'cancelled', phase: 'cancelled', cancellable: false })];
      await waitFor(`${row('body-race')}.dataset.downloadPhase==='cancelled'`);
      assert.equal(await evaluate(`${row('body-race')}.querySelector('[data-testid="download-cancel"]')===null`), true);
      holdLists = true;
      delayedCancelResponse.end(JSON.stringify(task('body-race', { status: 'cancelling', phase: 'cancelling', cancellable: false })));
      delayedCancelResponse = undefined;
      await waitHeld(heldLists);
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      assert.equal(await evaluate(`${row('body-race')}.dataset.downloadPhase`), 'cancelled');
      holdLists = false; await fulfill(heldLists.shift().requestId, tasks);
    });

    await t.test('switching accounts and unmounting discard late cancellation responses', async () => {
      tasks = [task('old-account')]; await refresh(); await waitFor(`${row('old-account')}!==null`);
      holdDeletes = true; await cancel('old-account'); await waitHeld(heldDeletes);
      tasks = [task('new-account', { user_email: 'next@example.invalid', status: 'completed', phase: 'completed', cancellable: false })];
      await evaluate(`window.__owner('next@example.invalid')`); await waitFor(`${row('new-account')}!==null&&${row('old-account')}===null`);
      const notices = await evaluate('window.__notices.length');
      await fulfill(heldDeletes.shift().requestId, { error: 'Late private failure' }, 500); await pause(100);
      assert.equal(await evaluate('window.__notices.length'), notices);
      assert.equal(await evaluate(`document.querySelector('input[type="url"]').value`), '');
      tasks = [task('unmounted', { user_email: 'next@example.invalid' })]; await refresh(); await waitFor(`${row('unmounted')}!==null`);
      await cancel('unmounted'); await waitHeld(heldDeletes);
      await evaluate('window.__visible(false)'); await waitFor(`document.querySelector('[data-download-id]')===null`);
      await fulfill(heldDeletes.shift().requestId, { error: 'Late unmount failure' }, 500); await pause(100);
      assert.equal(await evaluate('window.__notices.length'), notices);
    });
    assert.deepEqual(errors, []); assert.deepEqual(external, []);
  } finally {
    delayedCancelResponse?.destroy();
    page?.close();
    if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
    if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
    await server.close();
    for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const resolved = await realpath(profile); assert.equal(path.dirname(resolved), runtime); assert.ok(path.basename(resolved).startsWith('downloader-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
