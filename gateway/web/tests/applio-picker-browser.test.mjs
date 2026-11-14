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
const firstOwner = 'picker-owner@example.invalid';
const entry = (name, parent = '', is_dir = false) => ({ name, rel_path: parent ? `${parent}/${name}` : name, is_dir, size: is_dir ? 0 : 44, modified_at: 1 });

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

test('Applio portal picker uses private Drive, native acknowledgements and isolated uploads in Chromium', { timeout: 150000 }, async t => {
  assert.ok(browserPath, 'Use the Docker Chromium runtime');
  assert.equal(await realpath(project), project);
  let runtime = project;
  for (const part of ['target', 'frontend-tests']) {
    runtime = path.join(runtime, part);
    try { const meta = await lstat(runtime); assert.ok(meta.isDirectory() && !meta.isSymbolicLink()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await mkdir(runtime); }
    assert.equal(await realpath(runtime), runtime);
  }
  const profile = await mkdtemp(path.join(runtime, 'apick-'));
  const reports = path.join(project, 'target/applio-picker-browser');
  await mkdir(reports, { recursive: true });
  assert.equal(await realpath(reports), reports);
  const environment = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(key => [key, process.env[key]]));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = profile;
  const fixturePath = path.join(web, '__applio_picker_fixture__.tsx');
  const fixture = `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{ApplioView}from'/src/components/ApplioView';import{changeLocale,displayMessage}from'/src/i18n';import'/src/index.css';
    window.__notices=[];window.__handled=[];window.__locale=changeLocale;
    function Fixture(){const[email,setEmail]=useState(${JSON.stringify(firstOwner)});const[visible,setVisible]=useState(true);const[pending,setPending]=useState(null);window.__owner=setEmail;window.__visible=setVisible;window.__pending=setPending;return <main style={{padding:12}}>{visible&&<ApplioView userEmail={email} pendingAudio={pending} onAudioHandled={id=>{window.__handled.push(id);setPending(null);}} notify={(type,text)=>window.__notices.push({type,text:displayMessage(text)})} onQuickUpload={async(file,target)=>{const bytes=Array.from(new Uint8Array(await file.slice(0,8).arrayBuffer()));const response=await fetch('/__picker-upload',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:file.name,relative:file.webkitRelativePath,size:file.size,target,owner:email,bytes})});const data=await response.json();if(!response.ok)throw Error(data.error);return data;}}/>}</main>};createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);`;
  const listings = new Map([
    ['', [entry('Library', '', true), entry('applio', '', true), entry('root.pth'), entry('root.onnx'), entry('voice.index'), entry('song.wav'), entry('notes.pdf'), { ...entry('unsafe.pth'), rel_path: '../unsafe.pth' }]],
    ['applio', [entry('datasets', 'applio', true), entry('audios', 'applio', true)]],
    ['applio/datasets', [entry('existing.wav', 'applio/datasets')]],
    ['applio/audios', [entry('existing.wav', 'applio/audios')]],
    ['Library', [entry('Voices', 'Library', true), entry('Samples', 'Library', true)]],
    ['Library/Voices', [entry('deep.pth', 'Library/Voices'), entry('deep.onnx', 'Library/Voices'), entry('deep.index', 'Library/Voices'), entry('a-long-file-name-that-still-needs-to-wrap-on-a-small-phone-screen.pth', 'Library/Voices')]],
    ['Library/Samples', [entry('nested', 'Library/Samples', true), entry('clip.wav', 'Library/Samples'), entry('notes.docx', 'Library/Samples')]],
    ['Library/Samples/nested', [entry('second.flac', 'Library/Samples/nested')]],
  ]);
  let owner = firstOwner, runtimeId = 'runtime-one', frameGeneration = 0;
  let runtimeMode = 'ready', published = false, nextStartFailure = false, holdStarts = false;
  const heldStarts = [];
  let nextListFailure = false, nextImportFailure = false, holdImports = false, holdUploads = false, holdListPath = null, nextImportResult = null;
  const calls = [], heldImports = [], heldUploads = [], heldLists = [], responses = new Set(), errors = [], external = [];
  const reply = (response, data, status = 200) => { responses.delete(response); if (!response.destroyed) { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(data)); } };
  const imported = body => {
    const name = body.path.split('/').pop(); const directory = body.kind === 'dataset' || body.kind === 'batch-input';
    const prefix = body.kind === 'dataset' ? 'applio/datasets/' : body.kind === 'audio' || body.kind === 'batch-input' ? 'applio/audios/' : 'applio/models/';
    if (directory && body.path === prefix.slice(0, -1)) return { ok: true, rel_path: body.path, is_dir: true };
    const collisionName = directory ? `${name}(1)` : name.replace(/(\.[^.]+)$/, '(1)$1');
    return { ok: true, rel_path: prefix + collisionName, is_dir: directory };
  };
  const nativeHtml = () => `<!doctype html><html lang="en"><body style="font:16px sans-serif;padding:24px"><h1>Native picker message fixture</h1><p>Applio iframe message contract; no backend or GPU inference.</p><script>
    window.__generation=${++frameGeneration};window.__received=[];window.__uvr=[];window.__autoAck=false;
    window.__pick=data=>parent.postMessage({type:'open-service:pick-file',...data},location.origin);
    window.__answer=(requestId,target,ok)=>parent.postMessage({type:'open-service:file-selected',requestId,target,ok},location.origin);
    window.addEventListener('message',event=>{if(event.origin!==location.origin||event.source!==parent||event.data?.type!=='open-service:file-picked')return;window.__received.push(event.data);if(!event.data.cancelled&&window.__autoAck)window.__answer(event.data.requestId,event.data.target,true);});
    window.addEventListener('message',event=>{if(event.origin!==location.origin||event.source!==parent||event.data?.type!=='open-service:uvr-select')return;window.__uvr.push(event.data);parent.postMessage({type:'open-service:uvr-selected',requestId:event.data.requestId,ok:true},location.origin);});
    </script></body></html>`;
  const server = await createServer({ configFile: false, root: web, plugins: [react(), tailwindcss(), {
    name: 'applio-picker-fixture',
    resolveId(id) { if (id === '/__applio_picker_fixture__.tsx') return fixturePath; },
    load(id) { if (id === fixturePath) return fixture; },
    configureServer(vite) { vite.middlewares.use(async (request, response, next) => {
      try {
        const url = new URL(request.url, 'http://fixture.invalid');
        if (url.pathname === '/__applio-picker') {
          response.setHeader('Content-Type', 'text/html'); response.end(await vite.transformIndexHtml(url.pathname, '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/__applio_picker_fixture__.tsx"></script></body></html>')); return;
        }
        if (url.pathname === '/applio/gradio/') { response.setHeader('Content-Type', 'text/html'); response.end(nativeHtml()); return; }
        if (!url.pathname.startsWith('/api/') && url.pathname !== '/__picker-upload') return next();
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        const call = { path: url.pathname, method: request.method, query: Object.fromEntries(url.searchParams), body, owner, runtimeId };
        calls.push(call);
        if (url.pathname === '/api/applio/workspace' && request.method === 'GET') return reply(response, {
          occupied_by_email: runtimeMode === 'stopped' ? null : runtimeMode === 'other' ? 'other-owner@example.invalid' : owner,
          gradio_running: runtimeMode === 'ready', runtime_state: runtimeMode === 'stopped' ? 'stopped' : 'ready',
          runtime_id: runtimeMode === 'stopped' ? null : runtimeId, container_status: runtimeMode === 'stopped' ? 'Stopped' : 'running', container_note: '', models: [
            { name: 'downloaded.pth', rel_path: 'applio/models/downloaded.pth', scope: 'personal', size: 10, origin: 'downloaded', can_publish: true, published, model_id: 'downloaded-model' },
            { name: 'private.pth', rel_path: 'applio/models/private.pth', scope: 'personal', size: 10, origin: 'private', can_publish: false },
            { name: 'public.pth', rel_path: 'applio_models/other/public.pth', scope: 'public', size: 10, published: true },
          ],
        });
        if (url.pathname === '/api/applio/runtime' && request.method === 'POST') {
          if (body.action === 'start_docker') {
            if (nextStartFailure) { nextStartFailure = false; return reply(response, { error: 'Fixture startup failed' }, 503); }
            if (holdStarts) { responses.add(response); heldStarts.push({ response }); return; }
            runtimeMode = 'ready'; runtimeId = 'manual-runtime-' + frameGeneration;
          } else if (body.action === 'stop_docker') runtimeMode = 'stopped';
          else throw Error('Unexpected runtime action');
          return reply(response, { ok: true });
        }
        if (url.pathname === '/api/applio/models/publish' && request.method === 'POST') { assert.equal(body.rel_path, 'applio/models/downloaded.pth'); published = true; return reply(response, { ok: true }); }
        if (url.pathname === '/api/applio/models/unpublish' && request.method === 'POST') { assert.equal(body.model_id, 'downloaded-model'); published = false; return reply(response, { ok: true }); }
        if (url.pathname === '/api/drive/files' && request.method === 'GET') {
          assert.equal(url.searchParams.get('scope'), 'personal'); const current = url.searchParams.get('path');
          assert.ok(listings.has(current), `Unexpected synthetic folder: ${current}`);
          const data = { scope: 'personal', current_path: current, items: listings.get(current), used_bytes: 44, quota_bytes: 1000000 };
          if (holdListPath === current) { responses.add(response); heldLists.push({ response, data }); return; }
          if (nextListFailure) { nextListFailure = false; return reply(response, { error: 'Fixture listing failed' }, 503); }
          return reply(response, data);
        }
        if (url.pathname === '/api/applio/import' && request.method === 'POST') {
          const data = nextImportResult || imported(body); nextImportResult = null;
          if (holdImports) { responses.add(response); heldImports.push({ response, data, call }); return; }
          if (nextImportFailure) { nextImportFailure = false; return reply(response, { error: 'Fixture import failed' }, 503); }
          return reply(response, data);
        }
        if (url.pathname === '/__picker-upload' && request.method === 'POST') {
          const data = { rel_path: `${body.target}/${body.name.replace(/(\.[^.]+)$/, '(1)$1')}`, filename: body.name };
          if (holdUploads) { responses.add(response); heldUploads.push({ response, data, call }); return; }
          return reply(response, data);
        }
        if (url.pathname === '/api/drive/item' && request.method === 'DELETE') {
          assert.equal(body, null, 'The real Drive DELETE endpoint reads query parameters, not JSON');
          assert.equal(call.query.scope, 'personal');
          assert.match(call.query.path || '', /^\.applio-imports\/[a-f0-9-]{36}$/);
          return reply(response, { ok: true });
        }
        throw Error(`Unexpected picker API: ${request.method} ${url.pathname}`);
      } catch (error) { errors.push(error.stack); reply(response, { error: error.message }, 500); }
    }); },
  }], cacheDir: path.join(profile, 'vite'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  let browser, browserCdp, page;
  try {
    await server.listen(); const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMP: profile, TEMP: profile, TMPDIR: profile } });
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
    page.on('Fetch.requestPaused', ({ requestId, request }) => { void (async () => {
      if (new URL(request.url).origin !== origin) { external.push(request.url); await page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); }
      else await page.send('Fetch.continueRequest', { requestId });
    })().catch(error => {
      // React cleanup can abort a paused request before Chromium handles continueRequest.
      if (error.message !== 'Invalid InterceptionId.') errors.push(error.message);
    }); });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','zh-CN');window.__ignoreAbort=false;const originalFetch=window.fetch;window.fetch=(input,init)=>originalFetch(input,window.__ignoreAbort&&String(input).startsWith('/api/')?{...init,signal:undefined}:init);` });
    const evaluate = async expression => { const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result.value; };
    const waitFor = async (expression, timeout = 10000) => { for (const end = Date.now() + timeout; Date.now() < end;) { if (await evaluate(expression)) return; await pause(30); } throw Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`); };
    const waitHeld = async queue => { for (const end = Date.now() + 10000; !queue.length && Date.now() < end;) await pause(30); assert.ok(queue.length, 'Expected the deliberately delayed HTTP request'); };
    const frame = `document.querySelector('iframe[title="Applio Gradio WebUI"]').contentWindow`;
    const dialog = `document.querySelector('[data-testid="applio-file-picker"]')`;
    const item = rel => `${dialog}.querySelector(${JSON.stringify(`[data-picker-path="${rel}"]`)})`;
    const click = async expression => {
      const point = await evaluate(`(()=>{const button=${expression};if(!button||button.disabled)throw Error('Expected an enabled picker button');button.scrollIntoView({block:'center'});const r=button.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);if(!button.contains(hit))throw Error('Picker button is obscured');return{x,y}})()`);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    };
    const closed = () => waitFor(`${dialog}===null`);
    const request = async (requestId, target = 'voice-model', source = 'drive') => {
      await evaluate(`${frame}.__autoAck=false;${frame}.__pick(${JSON.stringify({ requestId, target, source })})`);
      await waitFor(`${dialog}!==null`);
      if (source === 'drive') await waitFor(`${item('Library')}!==null||${dialog}.querySelector('[role="alert"]')!==null`);
    };
    const cancel = async () => { await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`); await closed(); };
    const received = id => `${frame}.__received.filter(message=>message.requestId===${JSON.stringify(id)})`;
    const answer = (id, target, ok) => evaluate(`${frame}.__answer(${JSON.stringify(id)},${JSON.stringify(target)},${ok})`);
    const count = (pathname, method) => calls.filter(call => call.path === pathname && (!method || call.method === method)).length;
    const uploadFiles = async (files, directory = false) => {
      const document = await page.send('DOM.getDocument');
      const { nodeId } = await page.send('DOM.querySelector', { nodeId: document.root.nodeId, selector: `[data-testid="applio-file-picker"] input[type="file"]${directory ? '[multiple]' : ':not([multiple])'}` });
      assert.ok(nodeId, 'The production picker owns a real file input');
      await page.send('DOM.setFileInputFiles', { nodeId, files });
    };
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: `${origin}/__applio-picker` });
    await waitFor(`document.querySelector('iframe')?.contentWindow.__pick!==undefined`);

    await t.test('the actual native frame is required and deep Drive selections wait for its matching acknowledgement', async () => {
      assert.equal(await evaluate(`document.querySelector('a[target="_blank"]').getAttribute('href')`), '/applio');
      await evaluate(`window.postMessage({type:'open-service:pick-file',requestId:'forged-parent',target:'voice-model'},location.origin)`);
      await evaluate(`${frame}.__pick({requestId:'../invalid',target:'voice-model'});${frame}.__pick({requestId:'unknown-target',target:'terminal'})`);
      await pause(100); assert.equal(await evaluate(`${dialog}===null`), true);
      await request('deep-model');
      for (const [name, disabled] of [['root.pth', false], ['root.onnx', false], ['voice.index', true], ['song.wav', true], ['notes.pdf', true], ['../unsafe.pth', true]]) assert.equal(await evaluate(`${item(name)}.disabled`), disabled, name);
      await click(item('Library')); await waitFor(`${item('Library/Voices')}!==null`);
      await click(item('Library/Voices')); await waitFor(`${item('Library/Voices/deep.pth')}!==null`);
      await click(item('Library/Voices/deep.pth'));
      await waitFor(`${received('deep-model')}.some(message=>message.path==='applio/models/deep(1).pth')`);
      assert.deepEqual(calls.find(call => call.path === '/api/applio/import').body, { kind: 'voice-model', path: 'Library/Voices/deep.pth' });
      assert.equal(await evaluate(`${dialog}.getAttribute('aria-busy')`), 'true');
      await evaluate(`window.postMessage({type:'open-service:file-selected',requestId:'deep-model',target:'voice-model',ok:true},location.origin)`);
      await answer('wrong-request', 'voice-model', true); await answer('deep-model', 'index', true); await pause(100);
      assert.equal(await evaluate(`${dialog}!==null`), true, 'A forged or mismatched acknowledgement cannot complete the selection');
      await answer('deep-model', 'voice-model', true); await closed();
    });

    await t.test('index, blend and audio folder modes expose their own allowed files', async () => {
      await request('index-file', 'index');
      assert.equal(await evaluate(`${item('voice.index')}.disabled`), false); assert.equal(await evaluate(`${item('root.pth')}.disabled`), true);
      await evaluate(`${frame}.__autoAck=true`); await click(item('voice.index')); await closed();
      assert.equal(calls.filter(call => call.path === '/api/applio/import').at(-1).body.kind, 'index');
      await request('blend-file', 'blend-a');
      assert.equal(await evaluate(`${item('root.pth')}.disabled`), false); assert.equal(await evaluate(`${item('root.onnx')}.disabled`), true);
      await evaluate(`${frame}.__autoAck=true`); await click(item('root.pth')); await closed();
      await request('drive-folder', 'dataset');
      assert.equal(await evaluate(`${item('song.wav')}.disabled`), true);
      assert.equal(await evaluate(`${dialog}.querySelector('button:has(svg.lucide-check)').disabled`), true, 'The entire Drive root cannot become an audio dataset');
      await click(item('Library')); await waitFor(`${item('Library/Samples')}!==null`);
      await click(item('Library/Samples')); await waitFor(`${item('Library/Samples/clip.wav')}!==null`);
      await evaluate(`${frame}.__autoAck=true`); await click(`${dialog}.querySelector('button:has(svg.lucide-check)')`); await closed();
      assert.deepEqual(calls.filter(call => call.path === '/api/applio/import').at(-1).body, { kind: 'dataset', path: 'Library/Samples' });
      assert.equal(await evaluate(`${received('drive-folder')}.at(-1).path`), 'applio/datasets/Samples(1)');
    });

    await t.test('cancellation notifies the native frame and listing, import and native failures are retryable', async () => {
      const before = count('/api/applio/import'); await request('cancelled-picker'); await cancel();
      await waitFor(`${received('cancelled-picker')}.some(message=>message.cancelled===true)`); assert.equal(count('/api/applio/import'), before);
      nextListFailure = true; await request('retry-picker');
      await waitFor(`${dialog}.querySelector('[role="alert"]')?.textContent.includes('Fixture listing failed')`);
      await click(`${dialog}.querySelector('[role="alert"] button')`); await waitFor(`${item('root.pth')}!==null`);
      nextImportFailure = true; await click(item('root.pth'));
      await waitFor(`${dialog}.querySelector('[role="alert"]')?.textContent.includes('Fixture import failed')&&${item('root.pth')}.disabled===false`);
      await click(item('root.pth')); await waitFor(`${received('retry-picker')}.length>0`);
      await answer('retry-picker', 'voice-model', false);
      await waitFor(`${dialog}.querySelector('[role="alert"]')!==null&&${item('root.pth')}.disabled===false`);
      await evaluate(`${frame}.__autoAck=true`); await click(item('root.pth')); await closed();
    });

    await t.test('existing audio directory roots can be selected while file modes reject empty directory roots', async () => {
      for (const [target, root] of [['dataset', 'applio/datasets'], ['batch-input', 'applio/audios']]) {
        const id = `existing-root-${target}`; await request(id, target);
        await click(item('applio')); await waitFor(`${item(root)}!==null`);
        await click(item(root)); await waitFor(`${item(root + '/existing.wav')}!==null`);
        await evaluate(`${frame}.__autoAck=true`); await click(`${dialog}.querySelector('button:has(svg.lucide-check)')`); await closed();
        assert.deepEqual(calls.filter(call => call.path === '/api/applio/import').at(-1).body, { kind: target, path: root });
        assert.equal(await evaluate(`${received(id)}.at(-1).path`), root, 'Core returns an existing target directory without a new suffix');
      }
      for (const [target, root, source] of [['voice-model', 'applio/models', 'root.pth'], ['inference-audio', 'applio/audios', 'song.wav']]) {
        const id = `invalid-file-root-${target}`; await request(id, target);
        nextImportResult = { ok: true, rel_path: root, is_dir: false };
        await click(item(source)); await waitFor(`${dialog}.querySelector('[role="alert"]')!==null&&${dialog}.getAttribute('aria-busy')==='false'`);
        assert.equal(await evaluate(`${received(id)}.length`), 0, 'A file selection cannot deliver the directory itself to native Applio');
        await cancel();
      }
    });

    await t.test('a late folder listing cannot replace a newer navigation', async () => {
      await evaluate('window.__ignoreAbort=true'); await request('listing-race');
      holdListPath = 'Library'; await click(item('Library')); await waitHeld(heldLists);
      await click(`${dialog}.querySelector('[data-dialog-initial]')`); await waitFor(`${item('root.pth')}!==null`);
      holdListPath = null; const held = heldLists.shift(); reply(held.response, held.data); await pause(100);
      assert.equal(await evaluate(`${item('root.pth')}!==null&&${item('Library/Voices')}===null`), true);
      await cancel(); await evaluate('window.__ignoreAbort=false');
    });

    const wav = Buffer.alloc(48); wav.write('RIFF'); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40);
    const local = path.join(profile, 'inputs'); await mkdir(local);
    const single = path.join(local, 'computer.wav'); await writeFile(single, wav);
    const bad = path.join(local, 'not-audio.pdf'); await writeFile(bad, '%PDF synthetic');
    const mixed = path.join(local, 'MixedSet'); await mkdir(mixed); await writeFile(path.join(mixed, 'one.wav'), wav); await writeFile(path.join(mixed, 'notes.docx'), 'synthetic Word document'); await writeFile(path.join(mixed, 'notes.pdf'), '%PDF synthetic');
    const nested = path.join(local, 'NestedSet'); await mkdir(path.join(nested, 'nested'), { recursive: true }); await writeFile(path.join(nested, 'first.wav'), wav); await writeFile(path.join(nested, 'nested/second.flac'), wav);

    await t.test('computer files use returned collision names and delete only their temporary upload root', async () => {
      await request('computer-file', 'inference-audio', 'upload');
      const startUploads = count('/__picker-upload'), startImports = count('/api/applio/import');
      await uploadFiles([bad]); await waitFor(`${dialog}.querySelector('[role="alert"]')!==null`);
      assert.equal(count('/__picker-upload'), startUploads); assert.equal(count('/api/applio/import'), startImports);
      await uploadFiles([single]); await waitFor(`${received('computer-file')}.some(message=>message.path==='applio/audios/computer(1)(1).wav')`);
      const upload = calls.filter(call => call.path === '/__picker-upload').at(-1).body;
      assert.match(upload.target, /^\.applio-imports\/[a-f0-9-]{36}$/); assert.equal(upload.name, 'computer.wav'); assert.equal(upload.relative, ''); assert.equal(upload.size, wav.length); assert.deepEqual(upload.bytes, [...wav.subarray(0, 8)]);
      assert.deepEqual(calls.filter(call => call.path === '/api/applio/import').at(-1).body, { kind: 'audio', path: `${upload.target}/computer(1).wav` });
      assert.deepEqual(calls.filter(call => call.path === '/api/drive/item').at(-1).query, { scope: 'personal', path: upload.target });
      assert.equal(await evaluate(`${dialog}!==null`), true); await answer('computer-file', 'inference-audio', true); await closed();
    });

    await t.test('directory inputs reject mixed documents before uploading and preserve nested audio paths', async () => {
      await request('computer-folder', 'dataset', 'upload');
      assert.equal(await evaluate(`${dialog}.querySelector('input[multiple]').hasAttribute('webkitdirectory')`), true);
      const startUploads = count('/__picker-upload'), startImports = count('/api/applio/import');
      await uploadFiles([mixed], true); await waitFor(`${dialog}.querySelector('[role="alert"]')!==null`);
      assert.equal(count('/__picker-upload'), startUploads, 'The whole folder is validated before its first upload'); assert.equal(count('/api/applio/import'), startImports);
      await uploadFiles([nested], true); await waitFor(`${received('computer-folder')}.some(message=>message.path==='applio/datasets/NestedSet(1)')`);
      const uploads = calls.filter(call => call.path === '/__picker-upload').slice(startUploads).map(call => call.body);
      assert.equal(uploads.length, 2); const scratch = uploads[0].target.split('/').slice(0, 2).join('/');
      assert.deepEqual(uploads.map(upload => [upload.relative, upload.target]).sort(), [['NestedSet/first.wav', `${scratch}/NestedSet`], ['NestedSet/nested/second.flac', `${scratch}/NestedSet/nested`]]);
      assert.deepEqual(calls.filter(call => call.path === '/api/applio/import').at(-1).body, { kind: 'dataset', path: `${scratch}/NestedSet` });
      assert.deepEqual(calls.filter(call => call.path === '/api/drive/item').at(-1).query, { scope: 'personal', path: scratch });
      await answer('computer-folder', 'dataset', true); await closed();
    });

    await t.test('account switches discard a late upload without importing or deleting under the next account', async () => {
      await request('old-account-upload', 'inference-audio', 'upload'); holdUploads = true;
      const startImports = count('/api/applio/import'), startDeletes = count('/api/drive/item'), generation = await evaluate(`${frame}.__generation`);
      await uploadFiles([single]); await waitHeld(heldUploads);
      owner = 'next-picker@example.invalid'; runtimeId = 'runtime-two'; await evaluate(`window.__owner(${JSON.stringify(owner)})`);
      await closed(); await waitFor(`document.querySelector('iframe')?.contentWindow.__generation>${generation}`);
      holdUploads = false; const held = heldUploads.shift(); reply(held.response, held.data); await pause(150);
      assert.equal(count('/api/applio/import'), startImports); assert.equal(count('/api/drive/item'), startDeletes);
      assert.equal(await evaluate(`${received('old-account-upload')}.length`), 0);
    });

    await t.test('runtime replacement rejects an old in-flight import and accepts the new native frame', async () => {
      await evaluate('window.__ignoreAbort=true'); await request('old-runtime-import'); holdImports = true;
      await click(item('root.pth')); await waitHeld(heldImports);
      const generation = await evaluate(`${frame}.__generation`); runtimeId = 'runtime-three';
      await waitFor(`document.querySelector('iframe')?.contentWindow.__generation>${generation}`, 8000); await closed();
      holdImports = false; const held = heldImports.shift(); reply(held.response, held.data); await pause(150);
      assert.equal(await evaluate(`${received('old-runtime-import')}.length`), 0); assert.equal(await evaluate(`${dialog}===null`), true);
      await evaluate('window.__ignoreAbort=false'); await request('new-runtime-import'); await evaluate(`${frame}.__autoAck=true`); await click(item('root.pth')); await closed();
    });

    await t.test('English and Chinese dialogs fit desktop and narrow phones without horizontal scrolling', async () => {
      for (const locale of ['zh-CN', 'en']) for (const width of [1360, 314]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await evaluate(`window.__locale(${JSON.stringify(locale)})`); const id = `screen-${locale}-${width}`;
        await request(id); await click(item('Library')); await waitFor(`${item('Library/Voices')}!==null`); await click(item('Library/Voices')); await waitFor(`${item('Library/Voices/deep.pth')}!==null`);
        await evaluate('document.fonts.ready');
        assert.equal(await evaluate(`${dialog}.querySelector('h2').textContent`), locale === 'en' ? 'Choose a voice model' : '选择声音模型');
        const geometry = await evaluate(`(()=>{const r=${dialog}.getBoundingClientRect();return {left:r.left,right:r.right,bottom:r.bottom,top:r.top,viewport:innerWidth,scroll:document.documentElement.scrollWidth,dialogWidth:${dialog}.clientWidth,dialogScroll:${dialog}.scrollWidth}})()`);
        assert.ok(geometry.left >= 0 && geometry.right <= width && geometry.top >= 0 && geometry.bottom <= 900, JSON.stringify(geometry));
        assert.equal(geometry.scroll, geometry.viewport); assert.equal(geometry.dialogScroll, geometry.dialogWidth);
        let screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(path.join(reports, `${locale}-${width}-drive.png`), Buffer.from(screenshot.data, 'base64'));
        await click(`${dialog}.querySelector('button[aria-pressed="false"]')`); await waitFor(`${dialog}.querySelector('input[type="file"]')!==null&&${dialog}.querySelector('[data-picker-path]')===null`);
        screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(path.join(reports, `${locale}-${width}-computer.png`), Buffer.from(screenshot.data, 'base64'));
        await cancel();
      }
    });

    let offlineCase = 0;
    const freshOffline = async (mode = 'stopped') => {
      owner = firstOwner; runtimeMode = mode; published = false; holdImports = false; holdUploads = false;
      await page.send('Page.navigate', { url: `${origin}/__applio-picker?offline=${++offlineCase}` });
      await waitFor(`document.querySelector('[data-testid="applio-offline-import"]')!==null&&document.querySelector('[data-model-key="personal:applio/models/downloaded.pth"]')!==null`);
      await waitFor(`!document.body.innerText.includes('正在连接 Applio')`);
    };
    const pickTarget = async target => {
      await click(`document.querySelector('button[role="combobox"][aria-label="导入类型"]')`);
      await click(`document.querySelector('[role="listbox"] [data-value="${target}"]')`);
    };
    const openOfflineDrive = async () => {
      await click(`document.querySelector('[data-testid="applio-import-drive"]')`);
      await waitFor(`${item('root.pth')}!==null`);
    };

    await t.test('idle and occupied workspaces allow private model management without starting a container', async () => {
      const starts = count('/api/applio/runtime');
      for (const mode of ['stopped', 'other']) {
        await freshOffline(mode);
        assert.equal(await evaluate(`document.querySelector('iframe')===null`), true);
        assert.equal(await evaluate(`document.querySelector('[data-testid="applio-start-workspace"]')!==null`), mode === 'stopped');
        assert.equal(await evaluate(`document.querySelector('[data-model-key="personal:applio/models/private.pth"] [role="switch"]')===null`), true);
        const toggle = `document.querySelector('[data-model-key="personal:applio/models/downloaded.pth"] [role="switch"]')`;
        await click(toggle); await waitFor(`${toggle}?.getAttribute('aria-checked')==='true'`);
        await click(toggle); await waitFor(`${toggle}?.getAttribute('aria-checked')==='false'`);
        const downloads = count('/api/applio/models/download');
        await evaluate(`(()=>{const input=document.querySelector('#applio-model-url');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'https://example.invalid/model.zip');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
        await waitFor(`document.querySelector('#applio-model-url').value==='https://example.invalid/model.zip'`);
        assert.equal(await evaluate(`document.querySelector('#applio-model-url').form.querySelector('button[type="submit"]').disabled`), true);
        await evaluate(`document.querySelector('#applio-model-url').form.requestSubmit()`); await pause(60);
        assert.equal(count('/api/applio/models/download'), downloads, 'An offline model URL never invokes the runtime downloader');
        await openOfflineDrive(); await click(item('root.pth')); await closed();
        await waitFor(`document.querySelector('[data-testid="applio-import-result"]')?.textContent==='applio/models/root(1).pth'`);
      }
      assert.equal(count('/api/applio/runtime'), starts, 'Browsing, publishing and pre-importing never start GPU');
    });

    await t.test('offline imports cover all five input types and keep computer collision paths without native acknowledgements', async () => {
      await freshOffline(); const starts = count('/api/applio/runtime');
      for (const [target, source, destination] of [
        ['voice-model', 'root.pth', 'applio/models/root(1).pth'], ['index', 'voice.index', 'applio/models/voice(1).index'],
        ['inference-audio', 'song.wav', 'applio/audios/song(1).wav'],
        ['dataset', 'applio/datasets', 'applio/datasets'], ['batch-input', 'applio/audios', 'applio/audios'],
      ]) {
        await pickTarget(target); await openOfflineDrive();
        if (target === 'dataset' || target === 'batch-input') {
          await click(item('applio')); await waitFor(`${item(source)}!==null`);
          await click(item(source)); await waitFor(`${item(source + '/existing.wav')}!==null`);
          await click(`${dialog}.querySelector('button:has(svg.lucide-check)')`);
        } else await click(item(source));
        await closed(); await waitFor(`document.querySelector('[data-testid="applio-import-result"]')?.textContent===${JSON.stringify(destination)}`);
        assert.equal(await evaluate(`document.querySelector('iframe')===null`), true);
      }
      await pickTarget('inference-audio');
      const deletes = count('/api/drive/item');
      await click(`document.querySelector('[data-testid="applio-import-computer"]')`); await waitFor(`${dialog}!==null`);
      await uploadFiles([single]); await closed();
      await waitFor(`document.querySelector('[data-testid="applio-import-result"]')?.textContent==='applio/audios/computer(1)(1).wav'`);
      assert.equal(count('/api/drive/item'), deletes + 1);
      assert.equal(count('/api/applio/runtime'), starts);
    });

    await t.test('pending separation waits for one explicit start, with retry and no restart after release or revisit', async () => {
      await freshOffline(); const starts = count('/api/applio/runtime');
      await evaluate(`window.__pending({ownerEmail:${JSON.stringify(firstOwner)},path:'applio/audios/queued(1).wav',requestId:'manual-separation'})`);
      await waitFor(`document.querySelector('[data-testid="applio-pending-audio"]')?.textContent.includes('queued(1).wav')`);
      await pause(5200); assert.equal(count('/api/applio/runtime'), starts, 'A queued handoff does not start a workspace on its own');
      nextStartFailure = true;
      await click(`document.querySelector('[data-testid="applio-start-workspace"]')`);
      await waitFor(`document.querySelector('[role="alert"]')?.textContent.includes('Fixture startup failed')`);
      assert.equal(count('/api/applio/runtime'), starts + 1);
      holdStarts = true;
      await evaluate(`(()=>{const button=document.querySelector('[data-testid="applio-start-workspace"]');button.click();button.click();})()`);
      await waitHeld(heldStarts); assert.equal(count('/api/applio/runtime'), starts + 2, 'Duplicate clicks remain one request');
      assert.equal(await evaluate(`document.querySelector('iframe')===null`), true);
      holdStarts = false; runtimeMode = 'ready'; runtimeId = 'manual-handoff-runtime'; reply(heldStarts.shift().response, { ok: true });
      await waitFor(`document.querySelector('iframe')?.contentWindow.__uvr?.some(message=>message.path==='applio/audios/queued(1).wav')`);
      await waitFor(`window.__handled.includes('manual-separation')`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="applio-pending-audio"]')===null`), true);
      await click(`[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='释放')`);
      await waitFor(`document.querySelector('iframe')===null&&document.querySelector('[data-testid="applio-offline-import"]')!==null`);
      const afterRelease = count('/api/applio/runtime'); await pause(5200);
      assert.equal(count('/api/applio/runtime'), afterRelease);
      await freshOffline(); await pause(120);
      assert.equal(count('/api/applio/runtime'), afterRelease, 'A new visit also requires an explicit start');
    });

    await t.test('an offline import finishing after an account switch cannot populate the next library', async () => {
      await freshOffline(); await evaluate('window.__ignoreAbort=true'); await openOfflineDrive(); holdImports = true;
      await click(item('root.pth')); await waitHeld(heldImports);
      const notices = await evaluate('window.__notices.length'); owner = 'offline-next@example.invalid';
      await evaluate(`window.__owner(${JSON.stringify(owner)})`); await closed();
      holdImports = false; reply(heldImports.shift().response, { ok: true, rel_path: 'applio/models/old-private.pth', is_dir: false }); await pause(100);
      assert.equal(await evaluate(`document.querySelector('[data-testid="applio-import-result"]')===null`), true);
      assert.equal(await evaluate('window.__notices.length'), notices);
    });

    await t.test('the offline library and import controls fit English and Chinese desktop and mobile screens', async () => {
      await freshOffline(); const starts = count('/api/applio/runtime');
      for (const locale of ['zh-CN', 'en']) for (const width of [1360, 314]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
        await evaluate(`window.__locale(${JSON.stringify(locale)})`); await evaluate('document.fonts.ready');
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const geometry = await evaluate(`(()=>{const button=document.querySelector('[data-testid="applio-start-workspace"]'),r=button.getBoundingClientRect();return {viewport:innerWidth,scroll:document.documentElement.scrollWidth,left:r.left,right:r.right}})()`);
        assert.equal(geometry.viewport, width); assert.equal(geometry.scroll, width); assert.ok(geometry.left >= 0 && geometry.right <= width);
        assert.equal(await evaluate(`document.querySelector('[data-testid="applio-start-workspace"]').textContent`), locale === 'en' ? 'Start voice workspace' : '启动语音工坊');
        const screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        await writeFile(path.join(reports, `offline-${locale}-${width}.png`), Buffer.from(screenshot.data, 'base64'));
      }
      assert.equal(count('/api/applio/runtime'), starts);
    });
    assert.deepEqual(errors, []); assert.deepEqual(external, []);
    await writeFile(path.join(reports, 'summary.json'), JSON.stringify({ ok: true, assertions: ['frame-source', 'matching-native-ack', 'private-drive-navigation', 'file-types', 'retry', 'cancel', 'late-list', 'collision-names', 'real-file-input', 'mixed-folder-reject', 'nested-folder', 'account-race', 'runtime-race', 'i18n-responsive', 'manual-start', 'offline-library', 'five-offline-inputs', 'pending-audio-waits', 'offline-account-race'], screenshots: 12, uploads: count('/__picker-upload'), imports: count('/api/applio/import') }, null, 2));
  } finally {
    for (const response of responses) response.destroy();
    page?.close();
    if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
    if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
    await server.close();
    for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const resolved = await realpath(profile); assert.equal(path.dirname(resolved), runtime); assert.ok(path.basename(resolved).startsWith('apick-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
