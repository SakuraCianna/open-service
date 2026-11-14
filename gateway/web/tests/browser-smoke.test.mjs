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

const browserPath = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find((candidate) => existsSync(candidate));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const callback = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) callback?.reject(new Error(message.error.message));
      else callback?.resolve(message.result);
    } else {
      for (const listener of listeners.get(message.method) || []) listener(message.params);
    }
  });
  socket.addEventListener('close', () => {
    for (const callback of pending.values()) callback.reject(new Error('Browser connection closed'));
    pending.clear();
  });
  return {
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, listener) {
      listeners.set(method, [...(listeners.get(method) || []), listener]);
    },
    close() { socket.close(); },
  };
}

test('isolated browser regression: directory, upload/logout, locale, preview and model privacy', { skip: !browserPath, timeout: 180000 }, async () => {
  const projectRoot = path.resolve(import.meta.dirname, '../../..');
  const canonicalProject = await realpath(projectRoot);
  assert.equal(path.relative(projectRoot, canonicalProject), '', 'Project directory cannot redirect outside its path');
  let runtimeRoot = canonicalProject;
  for (const segment of ['target', 'frontend-tests']) {
    runtimeRoot = path.join(runtimeRoot, segment);
    try {
      const metadata = await lstat(runtimeRoot);
      assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink(), 'Test directory cannot redirect through a link');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(runtimeRoot);
    }
    assert.equal(path.relative(runtimeRoot, await realpath(runtimeRoot)), '', 'Test directory must stay inside the project');
  }
  const profile = await mkdtemp(path.join(runtimeRoot, 'browser-'));
  const previousTemporary = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map((name) => [name, process.env[name]]));
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = runtimeRoot;
  const server = await createServer({ configFile: false, root: path.join(projectRoot, 'gateway/web'), plugins: [react(), tailwindcss()], cacheDir: path.join(profile, 'vite-cache'), server: { host: '127.0.0.1', port: 0, open: false, hmr: false, watch: null } });
  let browser;
  let browserCdp;
  let page;
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = spawn(browserPath, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--disable-breakpad', '--disable-crash-reporter', '--disable-component-update',
      `--disk-cache-dir=${path.join(profile, 'cache')}`, `--crash-dumps-dir=${path.join(profile, 'crashes')}`,
      `--user-data-dir=${profile}`, '--window-size=1360,900', 'about:blank',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
    const debuggingUrl = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Browser did not open a debugging endpoint')), 15000);
      browser.once('error', (error) => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', (chunk) => {
        output += chunk.toString();
        const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    browserCdp = await connect(debuggingUrl);
    const debuggingOrigin = new URL(debuggingUrl).origin.replace('ws:', 'http:');
    const protocol = await (await fetch(`${debuggingOrigin}/json/protocol`)).json();
    assert.ok(protocol.domains.some((domain) => domain.domain === 'Fetch' && domain.commands.some((command) => command.name === 'fulfillRequest')));
    const targets = await (await fetch(`${debuggingOrigin}/json/list`)).json();
    page = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "try { localStorage.setItem('open-service:locale', 'zh-CN'); } catch {}" });
    await page.send('Network.enable');
    const onlineFontRequests = [];
    page.on('Network.requestWillBeSent', ({ request }) => {
      if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(request.url)) onlineFontRequests.push(request.url);
    });
    await page.send('Network.setBlockedURLs', { urls: ['*fonts.googleapis.com*', '*fonts.gstatic.com*'] });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class {
        static OPEN = 1; readyState = 1;
        constructor(url, protocols) { if (!String(url).includes('/api/')) return new NativeWebSocket(url, protocols); window.__monitorSocket=this; setTimeout(()=>this.onopen?.(),0); }
        send() {} close() { this.readyState = 3; this.onclose?.(); } addEventListener() {} removeEventListener() {}
      };
    })();` });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }, { urlPattern: '*/applio/gradio/*' }] });

    const userA = { id: 1, email: 'a@example.test', storage_dir: 'a', role: 'admin', quota_gb: 37 };
    const userB = { id: 2, email: 'b@example.test', storage_dir: 'b', role: 'user', quota_gb: 50 };
    let currentUser = userA;
    let loggedOut = false;
    let slowDirectory = null;
    let holdChunk = null;
    let holdComplete = null;
    let nextSavedName = 'renamed(1).txt';
    const uploadedNames = [];
    let chunkStarted = false;
    let completeStarted = false;
    let lastPreviewRange;
    let ownsRuntime = false;
    let applioEnabled = false;
    let toolboxEnabled = true;
    let driveEnabled = true;
    let failNextStop = false;
    let holdServiceAction = null;
    const serviceActions = [];
    let published = false;
    let downloadUrl;
    let otherRuntimeOwner = null;
    let applioRuntimeState = null;
    let applioRuntimeId = 'test-container:2026-11-13T00:00:00Z';
    let applioWorkspaceFailure = false;
    let runtimeStartFailures = 0;
    let holdRuntimeStart = null;
    let holdRuntimeStop = null;
    let holdModelDownload = null;
    const runtimeActions = [];
    const apiErrors = [];
    let snapshotRequests = 0;
    const item = (name, size = 3) => ({ name, rel_path: name, is_dir: false, size, modified_at: 0 });
    const models = () => [
      { name: 'voice.pth', rel_path: 'applio/models/downloaded/voice.pth', scope: 'personal', size: 10, modified_at: 0, origin: 'downloaded', can_publish: true, published, model_id: 'downloaded-id' },
      { name: 'voice.pth', rel_path: 'applio/models/trained/voice.pth', scope: 'personal', size: 10, modified_at: 0, origin: 'private', can_publish: false, published: false, model_id: 'trained-id' },
      { name: 'voice.pth', rel_path: 'applio_models/other/voice.pth', scope: 'public', size: 10, modified_at: 0, origin: 'downloaded', can_publish: false, published: true, model_id: 'public-id' },
    ];
    const workspace = () => {
      const owner = otherRuntimeOwner || (ownsRuntime ? currentUser.email : null);
      const runtimeState = applioRuntimeState || (owner ? 'ready' : 'stopped');
      return { occupied_by_email: owner, gradio_running: Boolean(owner && runtimeState === 'ready'), runtime_state: runtimeState, runtime_id: owner && runtimeState !== 'unknown' ? applioRuntimeId : null, gradio_url: '/applio/gradio/', container_status: runtimeState === 'initializing' ? '正在确认界面' : runtimeState === 'unknown' ? '模拟状态读取失败' : owner ? '运行中' : '未启动', container_note: runtimeState === 'unknown' ? '模拟状态读取失败' : runtimeState === 'initializing' ? '正在确认界面' : '', models: models() };
    };
    const snapshot = { timestamp: 0, system: { cpu_brand: 'test', cpu_cores: 1, cpu_usage_pct: 0, mem_used_bytes: 1, mem_total_bytes: 2, disk_used_bytes: 1, disk_total_bytes: 2, gpu: { available: false, name: '', utilization_pct: 0, vram_used_mib: 0, vram_total_mib: 1, temperature_c: 0, power_draw_w: 0 } }, services: [], active_tasks: [] };
    const service = (id, name, kind, enabled, running) => ({ service_id: id, display_name: name, description: { applio: '语音模型推理与训练，一次供一人使用。', drive: '个人文件和公共资源。', toolbox: '音频、图片与文件处理。' }[id], container_name: `open-service-${id}`, enabled, is_exclusive: id === 'applio', idle_timeout_minutes: 30, occupied_by_email: id === 'applio' && ownsRuntime ? currentUser.email : null, occupied_since: null, last_active_at: null, runtime_kind: kind, container_exists: kind === 'container' && ownsRuntime, container: { running, status_text: kind === 'container' ? running ? 'Up' : '未创建' : '—', cpu_pct: '—', mem_usage: '—', net_io: '—' } });
    const services = () => [service('applio', 'Applio', 'container', applioEnabled, ownsRuntime), service('drive', '网盘', 'native', driveEnabled, true), service('toolbox', '工具箱', 'builtin', toolboxEnabled, true)];

    page.on('Fetch.requestPaused', async ({ requestId, request }) => {
      const url = new URL(request.url);
      let data = {};
      let status = 200;
      let contentType = 'application/json';
      try {
        if (url.pathname.startsWith('/applio/gradio/')) {
          data = `<html><body>Isolated native Applio<input id="applio-draft" aria-label="推理草稿"><script>
            addEventListener('message',event=>{
              if(event.source!==parent||event.origin!==location.origin||event.data?.type!=='open-service:uvr-select')return;
              window.selectedAudio=event.data.path;
              parent.postMessage({type:'open-service:uvr-selected',requestId:event.data.requestId,ok:true},location.origin);
            });</script></body></html>`;
          contentType = 'text/html';
        }
        else if (url.pathname === '/api/auth/me') { data = loggedOut ? { error: 'logged out' } : currentUser; status = loggedOut ? 401 : 200; }
        else if (url.pathname === '/api/auth/logout') { loggedOut = true; }
        else if (url.pathname === '/api/auth/login') { currentUser = userB; loggedOut = false; data = { user: currentUser }; }
        else if (url.pathname === '/api/downloader/tasks') {
          data = [{ id: 'completed-wav', user_email: currentUser.email, url: 'https://example.invalid/audio', format_mode: 'wav_applio', target_folder: 'applio/audios', status: 'completed', progress_msg: '', output_file: 'applio/audios/downloaded(1).wav', created_at: 0 }];
        }
        else if (url.pathname === '/api/monitor/snapshot') { snapshotRequests++; data = { ...snapshot, services: services() }; }
        else if (/^\/api\/admin\/services\/[^/]+\/control$/.test(url.pathname)) {
          const id = url.pathname.split('/')[4];
          const action = JSON.parse(request.postData).action;
          serviceActions.push([id, action]);
          if (holdServiceAction) await holdServiceAction.promise;
          if (id === 'applio' && action === 'stop' && failNextStop) { failNextStop = false; status = 502; data = { error: '模拟停止失败' }; }
          else {
            if (id === 'applio') { ownsRuntime = action !== 'stop'; applioEnabled = ownsRuntime; }
            if (id === 'drive') driveEnabled = action === 'enable';
            if (id === 'toolbox') toolboxEnabled = action === 'enable';
            data = { ok: true };
          }
        }
        else if (url.pathname === '/api/drive/files') {
          const scope = url.searchParams.get('scope');
          const owner = currentUser;
          if (scope === 'personal' && slowDirectory) await slowDirectory.promise;
          data = { scope, current_path: url.searchParams.get('path'), used_bytes: 0, quota_bytes: 100000, items: scope === 'public' ? [item('public.txt')] : owner.id === 1 ? [item('private-a.txt'), item('huge.log', 1024 ** 3), ...uploadedNames.map(name => item(name))] : [item('private-b.txt')] };
        } else if (url.pathname === '/api/drive/search') {
          const scope = url.searchParams.get('scope'); const query = url.searchParams.get('q');
          data = { scope, query, items: uploadedNames.filter(name => name.includes(query)).map(name => item(name)), truncated: false, scanned_entries: uploadedNames.length };
        } else if (url.pathname === '/api/drive/shares') data = [];
        else if (url.pathname === '/api/drive/upload/init') data = { upload_id: 'isolated-upload', chunk_size: 8388608, total_chunks: 1, uploaded_chunks: [] };
        else if (url.pathname.startsWith('/api/drive/upload/chunk/')) { chunkStarted = true; if (holdChunk) await holdChunk.promise; }
        else if (url.pathname.startsWith('/api/drive/upload/complete/')) { completeStarted = true; if (holdComplete) await holdComplete.promise; uploadedNames.push(nextSavedName); data = { filename: nextSavedName, rel_path: nextSavedName }; }
        else if (url.pathname === '/api/drive/download') { lastPreviewRange = Object.entries(request.headers).find(([key]) => key.toLowerCase() === 'range')?.[1]; data = 'x'.repeat(512 * 1024); contentType = 'text/plain'; }
        else if (url.pathname === '/api/applio/workspace') {
          if (applioWorkspaceFailure) { status = 503; data = { error: '模拟状态请求失败' }; }
          else data = workspace();
        }
        else if (url.pathname === '/api/applio/runtime') {
          const action = JSON.parse(request.postData).action;
          assert.ok(['start_docker', 'stop_docker'].includes(action));
          runtimeActions.push(action);
          if (action === 'start_docker') {
            assert.equal(otherRuntimeOwner, null, 'A busy workspace must never be acquired automatically');
            if (holdRuntimeStart) await holdRuntimeStart.promise;
            if (runtimeStartFailures > 0) { runtimeStartFailures--; status = 503; data = { error: '模拟 Applio 启动失败' }; }
            else { ownsRuntime = true; applioEnabled = true; data = { message: '测试工作区已启动' }; }
          } else {
            if (holdRuntimeStop) await holdRuntimeStop.promise;
            ownsRuntime = false; applioEnabled = false; data = { message: '测试工作区已释放' };
          }
        }
        else if (url.pathname === '/api/applio/models/publish') { const body = JSON.parse(request.postData); assert.equal(body.rel_path, 'applio/models/downloaded/voice.pth'); published = true; data = { message: '模型已公开' }; }
        else if (url.pathname === '/api/applio/models/unpublish') { assert.equal(JSON.parse(request.postData).model_id, 'downloaded-id'); published = false; data = { message: '模型已撤回' }; }
        else if (url.pathname === '/api/applio/models/download') {
          downloadUrl = JSON.parse(request.postData).url;
          if (holdModelDownload) {
            await holdModelDownload.promise;
            status = 502; data = { error: '模型下载已中断（隔离测试）' };
          } else data = { message: '模型已下载' };
        }
        else { status = 404; data = { error: `Unmocked endpoint: ${url.pathname}` }; apiErrors.push(data.error); }
        await page.send('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: contentType }], body: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)).toString('base64') });
      } catch (error) {
        // An aborted request can disappear while its deliberately delayed mock is released.
        if (!/Invalid InterceptionId|Invalid state|No resource|Browser connection closed/.test(error.message)) apiErrors.push(error.message);
      }
    });
    const evaluate = async (expression) => {
      const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ': ' + result.exceptionDetails.exception?.description);
      return result.result.value;
    };
    const waitFor = async (expression) => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (await evaluate(expression)) return;
        await delay(80);
      }
      throw new Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`);
    };
    const waitForMock = async (condition, label) => {
      const deadline = Date.now() + 12000;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await delay(30);
      }
    };
    const click = (text) => evaluate(`(() => { const button = [...document.querySelectorAll('button')].find(node => node.textContent.trim() === ${JSON.stringify(text)}); if (!button) throw new Error('Button missing'); button.click(); })()`);
    const upload = (filename = 'private-a-upload.txt') => evaluate(`(() => { const transfer = new DataTransfer(); transfer.items.add(new File(['test'], ${JSON.stringify(filename)})); const input = document.querySelector('input[type=file]'); input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const search = (query) => evaluate(`(()=>{const input=document.querySelector('[data-testid="drive-search"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(query)});input.dispatchEvent(new Event('input',{bubbles:true}))})()`);

    await page.send('Page.navigate', { url: origin });
    await waitFor(`document.body.innerText.includes('private-a.txt')`);
    await evaluate(`void (window.__localeSearchInput = document.querySelector('[data-testid="drive-search"]'))`);
    await click('English');
    await waitFor(`document.documentElement.lang === 'en' && document.body.innerText.includes('My drive')`);
    assert.equal(await evaluate(`document.querySelector('[data-testid="drive-search"]') === window.__localeSearchInput && window.__localeSearchInput.placeholder === 'Search the entire drive'`), true, 'Language changes preserve controlled input nodes');
    assert.equal(await evaluate(`document.cookie.includes('os_locale=en') && localStorage.getItem('open-service:locale') === 'en'`), true);
    await click('中文');
    await waitFor(`document.documentElement.lang === 'zh-CN'`);
    await waitFor(`[...document.fonts].some(face => face.family.replaceAll('"','').replaceAll("'",'') === 'Google Sans Code')`);
    const fonts = await evaluate(`(async () => {
      const specs = [['Google Sans',500,'Open-Service'],['Google Sans Code',500,'123'],['Noto Sans SC',400,'我的网盘']];
      await Promise.all(specs.map(([family,weight,text]) => document.fonts.load(weight+' 16px "'+family+'"',text)));
      return specs.map(([family,weight,text]) => ({family, checked:document.fonts.check(weight+' 16px "'+family+'"',text), loaded:[...document.fonts].some(face => face.family.replaceAll('"','').replaceAll("'",'')===family && face.status==='loaded')}));
    })()`);
    assert.ok(fonts.every((font) => font.checked && font.loaded), JSON.stringify(fonts));
    const localFonts = await evaluate(`performance.getEntriesByType('resource').map(entry => entry.name).filter(url => url.startsWith(location.origin+'/fonts/'))`);
    assert.ok(localFonts.some((url) => url.includes('/google-sans/')) && localFonts.some((url) => url.includes('/noto-sans-sc/')));
    assert.ok(localFonts.some((url) => url.includes('/google-sans-code/')));

    await click('系统监控');
    await waitFor(`document.querySelector('[data-service-id="applio"]') !== null`);
    assert.equal(await evaluate(`document.querySelector('[data-service-control]') === null`), true, 'The monitor must remain read-only for administrators');
    assert.equal(await evaluate(`document.querySelector('button[aria-label^="重启"]') === null`), true);
    await click('管理服务');
    await waitFor(`document.querySelector('[data-service-id="applio"] [data-service-control="applio"]') !== null`);
    assert.equal(await evaluate(`document.querySelector('[data-service-control="applio"]').textContent.trim()`), '已关闭');
    assert.equal(await evaluate(`document.querySelector('[aria-label="重启网盘"]') === null && document.querySelector('[aria-label="重启工具箱"]') === null`), true);
    holdServiceAction = deferred();
    await evaluate(`document.querySelector('[data-service-control="applio"]').click()`);
    await waitFor(`document.querySelector('[data-service-control="applio"]').textContent.includes('启动中')`);
    assert.equal(await evaluate(`document.querySelector('[data-service-control="applio"]').disabled`), true);
    holdServiceAction.resolve(); holdServiceAction = null;
    await waitFor(`document.querySelector('[data-service-control="applio"]').textContent.trim() === '运行中'`);
    assert.equal(await evaluate(`document.querySelector('[aria-label="重启Applio"]') !== null`), true);
    holdServiceAction = deferred();
    await evaluate(`document.querySelector('[aria-label="重启Applio"]').click()`);
    await waitFor(`document.querySelector('[data-service-control="applio"]').textContent.includes('重启中')`);
    holdServiceAction.resolve(); holdServiceAction = null;
    await waitFor(`document.querySelector('[data-service-control="applio"]').textContent.trim() === '运行中'`);
    failNextStop = true;
    await evaluate(`document.querySelector('[data-service-control="applio"]').click()`);
    await waitFor(`document.querySelector('[data-service-id="applio"]').textContent.includes('模拟停止失败')`);
    assert.equal(await evaluate(`document.querySelector('[data-service-control="applio"]').textContent.trim()`), '运行中');
    holdServiceAction = deferred();
    await evaluate(`document.querySelector('[data-service-control="applio"]').click()`);
    await waitFor(`document.querySelector('[data-service-control="applio"]').textContent.includes('停止中')`);
    holdServiceAction.resolve(); holdServiceAction = null;
    await waitFor(`document.querySelector('[data-service-control="applio"]').textContent.trim() === '已关闭'`);
    assert.equal(await evaluate(`document.querySelector('[aria-label="重启Applio"]') === null`), true);
    await evaluate(`document.querySelector('[data-service-control="toolbox"]').click()`);
    await waitFor(`document.querySelector('[data-service-control="toolbox"]').textContent.trim() === '已关闭'`);
    await evaluate(`document.querySelector('[data-service-control="toolbox"]').click()`);
    await waitFor(`document.querySelector('[data-service-control="toolbox"]').textContent.trim() === '可用'`);
    await evaluate(`document.querySelector('[data-service-control="drive"]').click()`);
    await waitFor(`document.querySelector('[data-service-control="drive"]').textContent.trim() === '已关闭'`);
    await evaluate(`document.querySelector('[data-service-control="drive"]').click()`);
    await waitFor(`document.querySelector('[data-service-control="drive"]').textContent.trim() === '已启用'`);
    assert.deepEqual(serviceActions, [['applio','start'],['applio','restart'],['applio','stop'],['applio','stop'],['toolbox','disable'],['toolbox','enable'],['drive','disable'],['drive','enable']]);
    await click('系统监控');
    await waitFor(`document.querySelector('[data-service-id="applio"]') !== null && document.querySelector('[data-service-control]') === null`);
    const previews = path.join(canonicalProject, 'target', 'previews');
    try { await mkdir(previews); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    assert.ok(!(await lstat(previews)).isSymbolicLink());
    assert.equal(path.relative(previews, await realpath(previews)), '');
    for (const [size, width, height] of [['desktop',1360,900],['mobile',390,844]]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: size === 'mobile' });
      await evaluate(`document.querySelector('[data-service-id="applio"]').parentElement.parentElement.scrollIntoView({block:'start'})`);
      await delay(80);
      const screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const destination = path.join(previews, `service-cards-${size}.png`);
      try { const metadata=await lstat(destination); assert.ok(metadata.isFile()&&!metadata.isSymbolicLink()); } catch(error) { if(error.code!=='ENOENT') throw error; }
      await writeFile(destination, Buffer.from(screenshot.data,'base64'));
      if (size === 'mobile') {
        assert.ok(await evaluate(`document.querySelector('main').getBoundingClientRect().width > 350`));
        assert.ok(await evaluate(`document.documentElement.scrollWidth <= 390`));
      }
    }
    await page.send('Emulation.setDeviceMetricsOverride', { width:1360, height:900, deviceScaleFactor:1, mobile:false });
    await click('我的网盘');
    slowDirectory = deferred();
    await click('公共目录');
    await waitFor(`document.body.innerText.includes('public.txt')`);
    await click('个人文件');
    await delay(150);
    await click('公共目录');
    await waitFor(`document.body.innerText.includes('public.txt')`);
    slowDirectory.resolve();
    slowDirectory = null;
    await delay(200);
    assert.equal(await evaluate(`document.querySelector('tbody').innerText.includes('private-a.txt')`), false);
    assert.equal(await evaluate(`document.querySelector('tbody').innerText.includes('public.txt')`), true);

    await click('个人文件');
    await waitFor(`document.body.innerText.includes('private-a.txt')`);
    holdComplete = deferred();
    await upload();
    await waitForMock(() => completeStarted, 'upload completion');
    await click('English');
    await waitFor(`document.body.innerText.includes('Merging and verifying…')`);
    assert.equal(await evaluate(`document.body.innerText.includes('private-a-upload.txt')`), true, 'Language changes retain the active upload');
    await click('中文');
    await click('公共目录');
    await waitFor(`document.body.innerText.includes('public.txt')`);
    holdComplete.resolve();
    holdComplete = null;
    await waitFor(`document.body.innerText.includes('已上传 renamed(1).txt')`);
    await click('English');
    await waitFor(`document.body.innerText.includes('Uploaded renamed(1).txt')`);
    await click('中文');
    assert.equal(await evaluate(`document.querySelector('tbody').innerText.includes('private-a.txt')`), false);
    assert.equal(await evaluate(`document.querySelector('tbody').innerText.includes('public.txt')`), true);

    await evaluate(`document.querySelector('[data-testid="task-dock-toggle"]').click()`);
    await waitFor(`document.querySelector('[data-task-upload]')?.innerText.includes('renamed(1).txt')`);
    assert.equal(await evaluate(`document.querySelector('[data-task-upload]').innerText.includes('private-a-upload.txt')`), false, 'Completed uploads use the filename returned by Drive');
    await evaluate(`document.querySelector('[data-task-upload] button:has(svg.lucide-folder-open)').click()`);
    await waitFor(`document.querySelector('tbody').innerText.includes('private-a.txt')`);

    await search('search-upload');
    await waitFor(`document.querySelector('[data-testid="drive-empty-search"]')!==null`);
    nextSavedName = 'search-upload(1).txt'; await upload('source-search.txt');
    await waitFor(`document.querySelector('[data-drive-select="search-upload(1).txt"]')!==null`);
    assert.equal(await evaluate(`document.querySelector('[data-testid="drive-search"]').value`), 'search-upload', 'Successful uploads refresh active recursive results without editing the query');
    await search('');

    await click('个人文件');
    await waitFor(`document.body.innerText.includes('huge.log')`);
    await click('huge.log');
    await waitFor(`document.body.innerText.includes('仅预览前 256 KB')`);
    assert.equal(await evaluate(`document.querySelector('pre').textContent.length`), 256 * 1024);
    assert.equal(lastPreviewRange, 'bytes=0-262143');
    await evaluate(`document.querySelectorAll('.fixed.inset-0 button')[0].click()`);

    holdChunk = deferred();
    chunkStarted = false;
    await upload();
    await waitForMock(() => chunkStarted, 'upload chunk');
    await evaluate(`document.querySelector('button[title="退出登录"]').click()`);
    await waitFor(`document.querySelector('input[type=password]') !== null`);
    await evaluate(`(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      for (const [type, value] of [['email','b@example.test'],['password','password1']]) {
        const input = document.querySelector('input[type='+type+']'); setter.call(input,value); input.dispatchEvent(new Event('input',{bubbles:true}));
      }
    })()`);
    await click('English');
    await waitFor(`document.querySelector('input[aria-label="Password"]')?.value === 'password1'`);
    assert.equal(await evaluate(`document.querySelector('input[type=email]').value`), 'b@example.test');
    await click('中文');
    await evaluate(`document.querySelector('form').requestSubmit()`);
    await waitFor(`document.body.innerText.includes('private-b.txt')`);
    holdChunk.resolve();
    holdChunk = null;
    await delay(150);
    assert.equal(await evaluate(`document.body.innerText.includes('private-a-upload.txt')`), false);
    assert.equal(await evaluate(`document.body.innerText.includes('private-a.txt')`), false);
    assert.equal(await evaluate(`[...document.querySelectorAll('#service-navigation button')].some(button => button.textContent.trim() === '服务列表')`), false, 'Friends must not receive the administrator service entry');
    await click('系统监控');
    await waitFor(`document.querySelector('[data-service-id="applio"]') !== null`);
    assert.equal(await evaluate(`document.querySelector('[data-service-control]') === null`), true);
    assert.equal(await evaluate(`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === '管理服务')`), false);
    await evaluate(`window.history.replaceState({openServiceTab:'services'},'', '/');window.dispatchEvent(new PopStateEvent('popstate'))`);
    await waitFor(`document.querySelector('[data-service-id="applio"]') !== null && ![...document.querySelectorAll('main h2')].some(heading => heading.textContent.trim() === '服务列表')`);
    assert.equal(await evaluate(`document.querySelector('[data-service-control]') === null && document.querySelector('button[aria-label^="重启"]') === null`), true, 'A stale administrator tab must fall back to the read-only monitor');
    assert.equal(await evaluate(`[...document.querySelectorAll('#service-navigation button')].some(button => button.textContent.trim() === '服务列表')`), false);

    otherRuntimeOwner = 'friend@example.test';
    runtimeStartFailures = 1;
    holdRuntimeStart = deferred();
    await click('Applio 语音');
    await waitFor(`document.body.innerText.includes('friend@example.test 正在使用')`);
    assert.deepEqual(runtimeActions, [], 'Do not start or steal another user workspace');
    assert.equal(await evaluate(`document.querySelector('iframe') === null`), true);
    assert.equal(await evaluate(`document.querySelector('#applio-model-sharing') !== null`), true, 'Model browsing stays available while another user owns the workspace');
    assert.equal(await evaluate(`document.body.innerText.includes('轻量人声处理') || document.body.innerText.includes('sample_test_48k.wav')`), false);
    otherRuntimeOwner = null;
    await waitFor(`document.querySelector('[data-testid="applio-start-workspace"]') !== null`);
    assert.deepEqual(runtimeActions, [], 'Becoming idle must not automatically start a workspace');
    await evaluate(`(() => {const button=document.querySelector('[data-testid="applio-start-workspace"]');button.click();button.click();})()`);
    await waitForMock(() => runtimeActions.length === 1, 'single explicit workspace start');
    await waitFor(`document.body.innerText.includes('正在启动 Applio')`);
    holdRuntimeStart.resolve(); holdRuntimeStart = null;
    await waitFor(`document.body.innerText.includes('模拟 Applio 启动失败')`);
    await delay(5200);
    assert.deepEqual(runtimeActions, ['start_docker'], 'Polling and StrictMode must not repeat a failed explicit start');
    await click('重试');
    await waitFor(`document.querySelector('iframe[title="Applio Gradio WebUI"]') !== null`);
    assert.deepEqual(runtimeActions, ['start_docker', 'start_docker']);
    await waitFor(`Boolean(document.querySelector('iframe')?.contentDocument?.querySelector('#applio-draft'))`);
    await evaluate(`(() => { window.__stableApplioFrame = document.querySelector('iframe'); window.__stableApplioFrame.contentDocument.querySelector('#applio-draft').value = '保留推理输入'; })()`);
    const pageTimeOrigin = await evaluate('performance.timeOrigin');
    await click('English');
    await waitFor(`document.body.innerText.includes('Model sharing')`);
    assert.equal(await evaluate(`document.querySelector('iframe') === window.__stableApplioFrame && document.querySelector('iframe').contentDocument.querySelector('#applio-draft').value === '保留推理输入'`), true);
    assert.equal(await evaluate('performance.timeOrigin'), pageTimeOrigin);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 780, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate('document.documentElement.scrollWidth <= 320'), true, 'The English portal fits a narrow phone');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await click('中文');
    for (const [runtimeState, message] of [['initializing', '正在确认界面'], ['unknown', '模拟状态读取失败']]) {
      applioRuntimeState = runtimeState;
      await waitFor(`document.body.innerText.includes('${message}')`);
      assert.equal(await evaluate(`document.querySelector('iframe') === window.__stableApplioFrame`), true, 'A transient health result must preserve the iframe node');
      assert.equal(await evaluate(`document.querySelector('iframe').contentDocument.querySelector('#applio-draft').value`), '保留推理输入');
    }
    applioWorkspaceFailure = true;
    await waitFor(`document.body.innerText.includes('模拟状态请求失败')`);
    assert.equal(await evaluate(`document.querySelector('iframe') === window.__stableApplioFrame`), true, 'A failed status request must preserve the iframe');
    assert.equal(await evaluate(`document.querySelector('iframe').contentDocument.querySelector('#applio-draft').value`), '保留推理输入');
    applioRuntimeState = null;
    applioWorkspaceFailure = false;
    await waitFor(`!document.body.innerText.includes('模拟状态') && document.querySelector('iframe') === window.__stableApplioFrame`);
    assert.equal(await evaluate(`document.querySelector('iframe').contentDocument.querySelector('#applio-draft').value`), '保留推理输入');
    applioRuntimeId = 'test-container:2026-11-13T00:01:00Z';
    applioRuntimeState = 'initializing';
    await waitFor(`document.querySelector('iframe') === null`);
    applioRuntimeState = null;
    await waitFor(`Boolean(document.querySelector('iframe')?.contentDocument?.querySelector('#applio-draft'))`);
    assert.equal(await evaluate(`document.querySelector('iframe') === window.__stableApplioFrame`), false, 'A new container startup must replace the old iframe');
    assert.equal(await evaluate(`document.querySelector('iframe').contentDocument.querySelector('#applio-draft').value`), '');
    assert.equal(await evaluate(`document.querySelector('#applio-model-sharing') === null && document.querySelector('select') === null`), true);
    for (const [size, width, height] of [['desktop',1360,900],['mobile',390,844]]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: size === 'mobile' });
      await delay(80);
      assert.ok(await evaluate(`document.documentElement.scrollWidth <= ${width}`), 'Native entry must fit the viewport');
      assert.ok(await evaluate(`document.querySelector('iframe').getBoundingClientRect().height > 500`), 'Native app must use the main area');
      const screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const destination = path.join(previews, `applio-native-${size}.png`);
      try { const metadata = await lstat(destination); assert.ok(metadata.isFile() && !metadata.isSymbolicLink()); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await writeFile(destination, Buffer.from(screenshot.data, 'base64'));
    }
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await evaluate(`void (window.__nativeApplioFrame = document.querySelector('iframe'))`);
    await click('模型共享');
    await waitFor(`document.querySelector('#applio-model-sharing') !== null`);
    assert.equal(await evaluate(`document.querySelector('iframe') === window.__nativeApplioFrame`), true, 'Opening sharing must preserve the native app frame');
    await waitFor(`document.querySelectorAll('[data-model-group]').length === 2`);
    assert.equal(await evaluate(`document.querySelectorAll('[data-model-key] [role="switch"]').length`), 1);
    assert.equal(await evaluate(`document.querySelector('[data-model-group="public"] [role="switch"]')`), null);
    await evaluate(`document.querySelector('[data-model-key="personal:applio/models/downloaded/voice.pth"] [role="switch"]').click()`);
    await waitFor(`document.querySelector('[data-model-key="personal:applio/models/downloaded/voice.pth"] [role="switch"]')?.getAttribute('aria-checked') === 'true'`);
    await evaluate(`document.querySelector('[data-model-key="personal:applio/models/downloaded/voice.pth"] [role="switch"]').click()`);
    await waitFor(`document.querySelector('[data-model-key="personal:applio/models/downloaded/voice.pth"] [role="switch"]')?.getAttribute('aria-checked') === 'false'`);
    await evaluate(`Object.defineProperty(navigator, 'clipboard', {configurable:true,value:{writeText:async(value)=>{window.__copiedModelPath=value;}}})`);
    await evaluate(`document.querySelector('[data-model-key="personal:applio/models/trained/voice.pth"] button').click()`);
    await waitFor(`window.__copiedModelPath === 'applio/models/trained/voice.pth'`);
    await evaluate(`document.querySelector('[data-model-key="public:applio_models/other/voice.pth"] button').click()`);
    await waitFor(`window.__copiedModelPath === 'applio_models/other/voice.pth'`);
    await evaluate(`(() => { const input=document.querySelector('#applio-model-url'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'https://example.test/model.zip'); input.dispatchEvent(new Event('input',{bubbles:true})); input.form.requestSubmit(); })()`);
    await waitFor(`document.body.innerText.includes('模型已下载')`);
    assert.equal(downloadUrl, 'https://example.test/model.zip');
    await waitFor(`[...document.querySelectorAll('button')].some(node => node.textContent.trim() === '下载模型')`);
    holdModelDownload = deferred();
    holdRuntimeStop = deferred();
    await evaluate(`(() => { const input=document.querySelector('#applio-model-url'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'https://example.test/pending-model.zip'); input.dispatchEvent(new Event('input',{bubbles:true})); input.form.requestSubmit(); })()`);
    await waitFor(`document.body.innerText.includes('正在下载…')`);
    assert.equal(await evaluate(`[...document.querySelectorAll('button')].find(node => node.textContent.trim() === '释放').disabled`), false, 'A pending model download must not lock release');
    await evaluate(`(() => {const button=[...document.querySelectorAll('button')].find(node => node.textContent.trim() === '释放');button.click();button.click();})()`);
    await waitForMock(() => runtimeActions.filter((action) => action === 'stop_docker').length === 1, 'single release during model download');
    await waitFor(`document.querySelector('iframe') === null`);
    await waitFor(`[...document.querySelectorAll('button')].find(node => node.textContent.trim() === '释放')?.disabled === true`);
    holdRuntimeStop.resolve(); holdRuntimeStop = null;
    await waitFor(`document.querySelector('iframe') === null && document.querySelector('[data-testid="applio-start-workspace"]') !== null`);
    holdModelDownload.resolve(); holdModelDownload = null;
    await waitFor(`document.body.innerText.includes('模型下载已中断（隔离测试）')`);
    await delay(5200);
    assert.deepEqual(runtimeActions, ['start_docker', 'start_docker', 'stop_docker'], 'A deliberate release must not auto-start on the next poll');
    await evaluate('window.history.back()');
    await waitFor(`document.querySelector('[data-service-id="applio"]') !== null`);
    await evaluate('window.history.forward()');
    await waitFor(`document.querySelector('[data-testid="applio-start-workspace"]') !== null`);
    assert.equal(await evaluate(`document.querySelector('iframe') === null`), true, 'Returning to the page must not claim an idle workspace');
    assert.deepEqual(runtimeActions, ['start_docker', 'start_docker', 'stop_docker']);
    await click('启动语音工坊');
    await waitFor(`document.querySelector('iframe[title="Applio Gradio WebUI"]') !== null`);
    assert.deepEqual(runtimeActions, ['start_docker', 'start_docker', 'stop_docker', 'start_docker']);
    await evaluate('window.history.back()');
    await waitFor(`document.querySelector('[data-service-id="applio"]') !== null`);
    await evaluate('window.history.forward()');
    await waitFor(`document.querySelector('iframe[title="Applio Gradio WebUI"]') !== null`);
    assert.deepEqual(runtimeActions, ['start_docker', 'start_docker', 'stop_docker', 'start_docker'], 'An owned running workspace must embed without another start');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await waitFor(`getComputedStyle(document.querySelector('#service-navigation')).display === 'none'`);
    assert.ok(await evaluate(`document.querySelector('main').getBoundingClientRect().width > 350`));
    assert.ok(await evaluate(`document.documentElement.scrollWidth <= 390`));
    await evaluate(`document.querySelector('[aria-label="打开导航"]').click()`);
    await waitFor(`getComputedStyle(document.querySelector('#service-navigation')).display !== 'none'`);
    await click('我的网盘');
    await waitFor(`getComputedStyle(document.querySelector('#service-navigation')).display === 'none'`);
    const healthySnapshotCount = snapshotRequests;
    await delay(4300);
    assert.equal(snapshotRequests, healthySnapshotCount, 'Healthy monitor WS must suppress redundant HTTP polling');
    await click('系统监控');
    const socketSnapshot = { ...snapshot, services: services(), system: { ...snapshot.system, cpu_brand: 'WS monitor update' } };
    await evaluate(`window.__monitorSocket.onmessage({data:${JSON.stringify(JSON.stringify(socketSnapshot))}})`);
    await waitFor(`document.body.innerText.includes('WS monitor update')`);
    await evaluate(`window.__monitorSocket.close()`);
    await waitForMock(() => snapshotRequests > healthySnapshotCount, 'HTTP fallback after WS disconnect');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await click('媒体下载');
    await waitFor(`[...document.querySelectorAll('button')].some(button=>button.textContent.trim()==='去分离人声')`);
    await click('去分离人声');
    await waitFor(`document.querySelector('iframe[title="Applio Gradio WebUI"]')?.contentWindow.selectedAudio === 'applio/audios/downloaded(1).wav'`);
    await waitFor(`document.body.innerText.includes('已在 UVR 中选中音频')`);
    assert.equal(await evaluate(`document.body.innerText.includes('正在选择音频…')`), false, 'A matching native confirmation consumes the pending handoff');
    assert.deepEqual(apiErrors, []);
    assert.deepEqual(onlineFontRequests, [], 'All font families must load locally');
  } finally {
    if (page) page.close();
    if (browserCdp) {
      await browserCdp.send('Browser.close').catch(() => {});
      browserCdp.close();
    }
    if (browser && browser.exitCode === null) {
      await Promise.race([once(browser, 'exit'), delay(5000)]);
      if (browser.exitCode === null) browser.kill();
    }
    await server.close();
    const resolvedProfile = await realpath(profile);
    if (path.dirname(resolvedProfile) === runtimeRoot && path.basename(resolvedProfile).startsWith('browser-')) {
      await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    for (const [name, value] of Object.entries(previousTemporary)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
