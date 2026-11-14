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
const owner = 'tasks@example.invalid';
const task = (id, patch = {}) => ({ id, user_email: owner, url: `https://media.example.invalid/${id}.wav`, format_mode: 'wav_applio',
  target_folder: 'applio/audios', status: 'running', phase: 'downloading', progress_percent: 25, downloaded_bytes: 1024,
  total_bytes: 4096, speed_bytes_per_sec: 1024, eta_seconds: 3, cancellable: true, progress_msg: '', output_file: null, created_at: 1, ...patch });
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
    on(method, handler) { listeners.set(method, [...(listeners.get(method) || []), handler]); }, close() { socket.close(); },
  };
}

test('global task dock shares one poller and keeps results scoped to the account', { timeout: 90000 }, async t => {
  assert.ok(browserPath, 'Use the Docker Chromium runtime');
  assert.equal(await realpath(project), project);
  let runtime = project;
  for (const part of ['target', 'frontend-tests']) {
    runtime = path.join(runtime, part);
    try { const meta = await lstat(runtime); assert.ok(meta.isDirectory() && !meta.isSymbolicLink()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await mkdir(runtime); }
    assert.equal(await realpath(runtime), runtime);
  }
  const profile = await mkdtemp(path.join(runtime, 'tasks-'));
  const environment = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(key => [key, process.env[key]]));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = profile;
  const fixturePath = path.join(web, '__tasks_fixture__.tsx');
  const fixture = `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{TaskDock}from'/src/components/TaskDock';import{DownloaderView}from'/src/components/DownloaderView';import{useDownloadTasks}from'/src/hooks/useDownloadTasks';import{changeLocale,displayMessage}from'/src/i18n';import'/src/index.css';
    window.__notices=[];window.__actions=[];window.__locale=changeLocale;
    function Fixture(){const[email,setEmail]=useState(${JSON.stringify(owner)});const[view,setView]=useState('drive');const[enabled,setEnabled]=useState(true);const[uploads,setUploads]=useState([]);const controller=useDownloadTasks({accountKey:email,userEmail:email,enabled,notify:(type,text)=>window.__notices.push({type,text:displayMessage(text)})});window.__view=setView;window.__enabled=setEnabled;window.__refresh=()=>controller.refresh(true);window.__owner=email=>{setUploads([]);setEmail(email)};window.__uploads=items=>setUploads(items.map(item=>({file:new File(['sample'],item.name),scope:'personal',targetDir:'music',progressPct:25,uploadedChunks:1,totalChunks:4,speedBytesPerSec:1024,...item})));const action=(kind,path)=>window.__actions.push({kind,path});return <main><button id="outside">Outside</button>{view==='downloader'?<DownloaderView userEmail={email} controller={controller} onOpenDriveFolder={path=>action('folder',path)} onUseUVR={path=>action('uvr',path)} onWatchVideo={path=>action('watch',path)}/>:<div id="other-page">Drive</div>}<TaskDock key={email} userEmail={email} uploads={uploads} downloads={controller} onPause={id=>{action('pause',id);setUploads(old=>old.map(item=>item.id===id?{...item,status:'paused'}:item))}} onResume={task=>{action('resume',task.id);setUploads(old=>old.map(item=>item.id===task.id?{...item,status:'uploading'}:item))}} onClearUploads={()=>setUploads(old=>old.filter(item=>!['completed','error'].includes(item.status)))} onOpenFolder={(scope,path)=>action(scope+'-folder',path)} onUseUVR={path=>action('uvr',path)} onWatchVideo={path=>action('watch',path)}/></main>};createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);`;
  const server = await createServer({ configFile: false, root: web, plugins: [react(), tailwindcss(), {
    name: 'task-dock-fixture', resolveId(id) { if (id === '/__tasks_fixture__.tsx') return fixturePath; }, load(id) { if (id === fixturePath) return fixture; },
    configureServer(vite) { vite.middlewares.use(async (request, response, next) => {
      if (request.url !== '/__tasks') return next();
      response.setHeader('Content-Type', 'text/html');
      response.end(await vite.transformIndexHtml('/__tasks', '<!doctype html><html><body><div id="root"></div><script type="module" src="/__tasks_fixture__.tsx"></script></body></html>'));
    }); },
  }], cacheDir: path.join(profile, 'vite'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  let browser, browserCdp, page;
  let tasks = [task('working'), task('saving', { phase: 'saving', cancellable: false }),
    task('history', { status: 'completed', phase: 'completed', cancellable: false, output_file: 'downloads/old.mp4' }),
    task('foreign', { user_email: 'someone@example.invalid' })];
  let holdLists = false;
  const held = [], calls = [], errors = [], external = [];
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
    const fulfill = async (requestId, body) => {
      try { await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') }); }
      catch (error) { if (!/Invalid InterceptionId|Invalid state|No resource|Browser connection closed/.test(error.message)) errors.push(error.message); }
    };
    page.on('Fetch.requestPaused', event => { void (async () => {
      const { requestId, request } = event; const url = new URL(request.url);
      if (url.origin !== origin) { external.push(request.url); return page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); }
      if (!url.pathname.startsWith('/api/')) return page.send('Fetch.continueRequest', { requestId });
      calls.push({ method: request.method, path: url.pathname });
      if (url.pathname === '/api/downloader/tasks' && request.method === 'GET') {
        if (holdLists) { held.push({ requestId, tasks: structuredClone(tasks) }); return; }
        return fulfill(requestId, tasks);
      }
      if (url.pathname.startsWith('/api/downloader/tasks/') && request.method === 'DELETE') {
        const id = url.pathname.split('/').pop(); tasks = tasks.map(item => item.id === id ? { ...item, status: 'cancelled', phase: 'cancelled', cancellable: false } : item);
        return fulfill(requestId, tasks.find(item => item.id === id));
      }
      throw Error(`Unexpected task request ${request.method} ${url.pathname}`);
    })().catch(error => errors.push(error.message)); });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','zh-CN');const nativeFetch=window.fetch;window.fetch=(input,init)=>nativeFetch(input,window.__ignoreAbort&&String(input).startsWith('/api/downloader/tasks')?{...init,signal:undefined}:init);` });
    const evaluate = async expression => { const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result.value; };
    const wait = async expression => { for (const end = Date.now() + 15000; Date.now() < end;) { if (await evaluate(expression)) return; await pause(40); } throw Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`); };
    const waitHeld = async () => { for (const end = Date.now() + 15000; !held.length && Date.now() < end;) await pause(40); assert.ok(held.length); };
    const dockRow = id => `document.querySelector('[data-task-download="${id}"]')`;
    const uploadRow = id => `document.querySelector('[data-task-upload="${id}"]')`;
    const open = async () => { await wait(`document.querySelector('[data-testid="task-dock-toggle"]')!==null`); if (!await evaluate(`document.querySelector('[data-testid="task-dock-toggle"]').getAttribute('aria-expanded')==='true'`)) await evaluate(`document.querySelector('[data-testid="task-dock-toggle"]').click()`); await wait(`document.querySelector('[data-testid="task-dock"] [role="dialog"]')!==null`); };
    await page.send('Page.navigate', { url: origin + '/__tasks' });
    await wait(`document.querySelector('[data-testid="task-dock-toggle"]')!==null`);

    await t.test('a tab switch and the dock share the existing in-flight list and progress', async () => {
      await open(); assert.equal(await evaluate(`${dockRow('foreign')}===null`), true);
      assert.deepEqual(await evaluate('window.__notices'), [], 'Historical completed tasks do not notify on initial load');
      assert.equal(await evaluate(`${dockRow('saving')}.querySelector('button')===null`), true);
      holdLists = true; await evaluate('void window.__refresh()'); await waitHeld();
      const count = calls.filter(call => call.method === 'GET').length;
      for (const view of ['downloader', 'drive', 'downloader', 'drive']) { await evaluate(`window.__view(${JSON.stringify(view)})`); await pause(60); }
      await pause(2100); assert.equal(calls.filter(call => call.method === 'GET').length, count, 'Tab changes never create a second poller');
      tasks = tasks.map(item => item.id === 'working' ? { ...item, progress_percent: 75, downloaded_bytes: 3072 } : item);
      holdLists = false; await fulfill(held.shift().requestId, tasks);
      await wait(`${dockRow('working')}.querySelector('progress').value===75`);
      await evaluate(`window.__view('downloader')`); await wait(`document.querySelector('[data-download-id="working"] [role="progressbar"]')?.getAttribute('aria-valuenow')==='75'`);
      assert.equal(await evaluate(`!!document.querySelector('[data-download-id="foreign"]')`), true, 'The downloader retains its administrative list policy');
      await evaluate(`window.__view('drive')`); await wait(`!!document.querySelector('#other-page')`);
    });

    await t.test('completion notifies once across tabs and uses actual renamed outputs', async () => {
      tasks = tasks.map(item => ['working', 'foreign'].includes(item.id) ? { ...item, status: 'completed', phase: 'completed', cancellable: false, output_file: 'music/take(1).wav' } : item);
      await evaluate('void window.__refresh()'); await wait(`${dockRow('working')}.innerText.includes('take(1).wav')`);
      assert.deepEqual(await evaluate('window.__notices.map(item=>item.type)'), ['ok']);
      await evaluate('void window.__refresh()'); await pause(100); assert.equal(await evaluate('window.__notices.length'), 1);
      await evaluate(`${dockRow('working')}.querySelector('button:has(svg.lucide-audio-lines)').click()`);
      assert.deepEqual(await evaluate('window.__actions.at(-1)'), { kind: 'uvr', path: 'music/take(1).wav' });
      await open(); await evaluate(`${dockRow('working')}.querySelector('button:has(svg.lucide-folder-open)').click()`);
      assert.deepEqual(await evaluate('window.__actions.at(-1)'), { kind: 'personal-folder', path: 'music' });
      await open(); await evaluate(`${dockRow('history')}.querySelector('button:has(svg.lucide-tv)').click()`);
      assert.deepEqual(await evaluate('window.__actions.at(-1)'), { kind: 'watch', path: 'downloads/old.mp4' });
    });

    await t.test('upload controls keep final paths and scratch imports have no standalone retry or result', async () => {
      const uploads = [
        { id: 'live', name: 'live.wav', status: 'uploading' }, { id: 'paused', name: 'paused.wav', status: 'paused' },
        { id: 'failed', name: 'failed.wav', status: 'error', errorMsg: 'Upload failed' },
        { id: 'saved', name: 'source.wav', status: 'completed', savedFilename: 'source(1).wav', savedRelPath: 'music/source(1).wav' },
        ...['uploading', 'paused', 'error', 'completed'].map(status => ({ id: 'scratch-' + status, name: 'scratch.wav', status, targetDir: '.applio-imports/uuid', savedRelPath: '.applio-imports/uuid/scratch.wav' })),
      ];
      await evaluate(`window.__uploads(${JSON.stringify(uploads)})`); await open(); await wait(`${uploadRow('live')}!==null`);
      assert.equal(await evaluate(`${uploadRow('scratch-uploading')}.querySelector('button')===null`), true);
      for (const state of ['paused', 'error', 'completed']) assert.equal(await evaluate(`${uploadRow('scratch-' + state)}===null`), true);
      await evaluate(`${uploadRow('live')}.querySelector('button').click()`); await wait(`${uploadRow('live')}.innerText.includes('继续')`);
      assert.deepEqual(await evaluate('window.__actions.at(-1)'), { kind: 'pause', path: 'live' });
      for (const id of ['live', 'paused', 'failed']) { await evaluate(`${uploadRow(id)}.querySelector('button').click()`); assert.deepEqual(await evaluate('window.__actions.at(-1)'), { kind: 'resume', path: id }); }
      assert.match(await evaluate(`${uploadRow('saved')}.innerText`), /source\(1\)\.wav/);
      await evaluate(`${uploadRow('saved')}.querySelector('button:has(svg.lucide-audio-lines)').click()`);
      assert.deepEqual(await evaluate('window.__actions.at(-1)'), { kind: 'uvr', path: 'music/source(1).wav' });
      await open(); await evaluate(`${uploadRow('saved')}.querySelector('button:has(svg.lucide-folder-open)').click()`);
      assert.deepEqual(await evaluate('window.__actions.at(-1)'), { kind: 'personal-folder', path: 'music' });
    });

    await t.test('the panel fits both languages at 314px, closes with Escape and clears finished entries', async () => {
      for (const locale of ['zh-CN', 'en']) for (const width of [314, 1360]) {
        await evaluate(`window.__locale(${JSON.stringify(locale)})`); await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await open(); await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const bounds = await evaluate(`(()=>{const panel=document.querySelector('[data-testid="task-dock"] [role="dialog"]'),r=panel.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,horizontal:document.documentElement.scrollWidth}})()`);
        assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.top >= 0 && bounds.bottom <= 900, JSON.stringify(bounds)); assert.ok(bounds.horizontal <= width);
        await writeFile(path.join(runtime, `task-dock-${locale}-${width}.png`), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      }
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await wait(`document.querySelector('[data-testid="task-dock-toggle"]').getAttribute('aria-expanded')==='false'`);
      assert.equal(await evaluate(`document.activeElement===document.querySelector('[data-testid="task-dock-toggle"]')`), true);
      await open(); await evaluate(`document.querySelector('[data-testid="task-dock"] header button').click()`);
      await wait(`${uploadRow('saved')}===null&&${dockRow('working')}===null&&${dockRow('history')}===null`);
      assert.equal(await evaluate(`${uploadRow('live')}!==null&&${dockRow('saving')}!==null`), true);
    });

    await t.test('account changes reject old lists and disabling the controller stops polling', async () => {
      await evaluate('window.__ignoreAbort=true'); holdLists = true; await evaluate('void window.__refresh()'); await waitHeld();
      const stale = held.shift(); tasks = [task('next', { user_email: 'next@example.invalid' })];
      await evaluate(`window.__owner('next@example.invalid')`); await waitHeld(); holdLists = false; await fulfill(held.shift().requestId, tasks); await open();
      await wait(`${dockRow('next')}!==null`); await fulfill(stale.requestId, stale.tasks); await pause(100);
      assert.equal(await evaluate(`${dockRow('working')}===null&&${dockRow('saving')}===null&&${uploadRow('live')}===null`), true);
      assert.equal(await evaluate('window.__notices.length'), 1);
      await evaluate('window.__enabled(false)'); await wait(`document.querySelector('[data-testid="task-dock"]')===null`);
      const count = calls.length; await pause(3300); assert.equal(calls.length, count);
    });
    assert.deepEqual(errors, []); assert.deepEqual(external, []);
  } finally {
    page?.close(); if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
    if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
    await server.close();
    for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const resolvedProfile = await realpath(profile);
    if (path.dirname(resolvedProfile) === runtime && path.basename(resolvedProfile).startsWith('tasks-')) await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
