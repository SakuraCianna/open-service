import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';

const project = path.resolve(import.meta.dirname, '../../..');
const browserPath = process.env.CHROME_PATH || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const COVER = 'cover-image-with-a-long-file-name-for-small-screens.png';
const userA = { id: 1, email: 'drive-a@example.invalid', storage_dir: 'drive-a', role: 'admin', quota_gb: 50 };
const userB = { id: 2, email: 'drive-b@example.invalid', storage_dir: 'drive-b', role: 'user', quota_gb: 50 };
const item = (name, size = 64, is_dir = false, rel_path = name) => ({ name, rel_path, size, is_dir, modified_at: 1 });
const initialItems = () => [item('Folder', 0, true), item('Destination', 0, true), item('archive.zip'), item(COVER), item('song.wav', 480044), item('clip.webm'), item('document.pdf'), item('notes.txt'), item('huge.log', 1024 ** 3), item('slow.txt'), item('move-a.txt'), item('move-b.txt')];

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
  socket.addEventListener('close', () => { for (const value of pending.values()) value.reject(new Error('Browser connection closed')); pending.clear(); });
  return {
    send(method, params = {}) {
      const id = ++next;
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
    },
    close() { socket.close(); },
  };
}

function silentWav() {
  const data = Buffer.alloc(480044);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(data.length - 44, 40);
  return data;
}

function fixturePdf() {
  let text = '%PDF-1.4\n';
  const offsets = [0];
  const content = 'BT /F1 18 Tf 20 100 Td (Drive preview test) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  objects.forEach((value, i) => { offsets.push(Buffer.byteLength(text)); text += `${i + 1} 0 obj\n${value}\nendobj\n`; });
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

test('drive preview, selection, move and delete work in the production interface', { timeout: 180000 }, async (t) => {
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
  const profile = await mkdtemp(path.join(runtime, 'drive-experience-'));
  const state = { user: userA, loggedOut: false, items: initialItems(), publicItems: [], writes: [], downloads: [], held: new Set(), slow: [], pdf: 'normal', pdfPending: [], moveFailure: '', deleteFailure: '', searches: [], searchHeld: [], holdSearch: false, searchFailure: false, archives: [], trash: [], trashFailure: false, holdTrash: false, trashHeld: [], restoreFailure: false };
  const wav = silentWav();
  const pdf = fixturePdf();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64');
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const json = (value, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };
    const hold = (list) => { state.held.add(response); list?.push(response); response.on('close', () => state.held.delete(response)); };
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      if (url.pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(request.method)) state.writes.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
      if (url.pathname === '/api/auth/me') return json(state.loggedOut ? {} : state.user, state.loggedOut ? 401 : 200);
      if (url.pathname === '/api/auth/logout') { state.loggedOut = true; return json({ ok: true }); }
      if (url.pathname === '/api/auth/login') { state.user = userB; state.loggedOut = false; return json({ user: userB }); }
      if (url.pathname === '/api/drive/shares' || url.pathname === '/api/admin/users') return json([]);
      if (url.pathname === '/api/downloader/tasks' && request.method === 'GET') return json([]);
      if (url.pathname === '/api/drive/search') {
        const scope = url.searchParams.get('scope'); const query = url.searchParams.get('q'); const kind = url.searchParams.get('kind');
        state.searches.push({ scope, query, kind });
        const candidates = scope === 'public' ? state.publicItems : state.user.id === 1 ? [...state.items, item('nested-song.wav', 100, false, 'Folder/nested-song.wav')] : [item('private-b.txt')];
        const items = candidates.filter(file => file.name.toLowerCase().includes(query.toLowerCase()) && (kind === 'all' || kind === 'audio' && /\.wav$/.test(file.name) || kind === 'folder' && file.is_dir));
        const result = { scope, query, items, truncated: query === 'nested', scanned_entries: candidates.length };
        if (state.holdSearch) { hold(); state.searchHeld.push({ response, result }); return; }
        if (state.searchFailure) return json({ error: 'Search unavailable' }, 503);
        return json(result);
      }
      if (url.pathname === '/api/drive/archive') {
        state.archives.push({ scope: url.searchParams.get('scope'), paths: JSON.parse(url.searchParams.get('paths')) });
        response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="files.zip"' });
        return response.end(Buffer.from('504b0506000000000000000000000000000000000000', 'hex'));
      }
      if (url.pathname === '/api/drive/trash') {
        if (request.method === 'DELETE') {
          if (state.clearFailure) { state.trash = state.trash.slice(1); return json({ error: 'Some items are busy' }, 409); }
          state.trash = []; return json({ ok: true });
        }
        if (state.holdTrash) { hold(); state.trashHeld.push({ response, result: { items: structuredClone(state.trash), retention_days: 7 } }); return; }
        if (state.trashFailure) return json({ error: 'Trash temporarily unavailable' }, 503);
        return json({ items: state.trash, retention_days: 7 });
      }
      if (url.pathname.startsWith('/api/drive/trash/')) {
        const id = url.pathname.split('/')[4]; const entry = state.trash.find(file => file.id === id);
        if (request.method === 'POST') {
          assert.deepEqual(body, { scope: 'personal' });
          if (state.restoreFailure) return json({ error: 'Restore temporarily unavailable' }, 409);
          state.trash = state.trash.filter(file => file.id !== id);
          const filename = 'move-a(1).txt'; const rel_path = 'Destination/' + filename;
          state.items.push(item(filename, entry.size, entry.is_dir, rel_path));
          return json({ ok: true, filename, rel_path });
        }
        state.trash = state.trash.filter(file => file.id !== id); return json({ ok: true });
      }
      if (url.pathname === '/api/monitor/snapshot') return json({ timestamp: 0, services: [], active_tasks: [], system: { cpu_brand: 'Test', cpu_cores: 1, cpu_usage_pct: 0, mem_used_bytes: 1, mem_total_bytes: 2, disk_used_bytes: 1, disk_total_bytes: 2, gpu: { available: false } } });
      if (url.pathname === '/api/drive/files') {
        const current_path = url.searchParams.get('path') || '';
        const items = url.searchParams.get('scope') === 'public' ? state.publicItems : current_path === 'Folder' ? [item('inside.txt', 10, false, 'Folder/inside.txt')]
          : current_path === 'Destination' ? [item('Nested', 0, true, 'Destination/Nested'), ...state.items.filter(file => file.rel_path.startsWith('Destination/'))]
          : current_path ? [] : state.user.id === 1 ? state.items : [item('private-b.txt')];
        return json({ scope: url.searchParams.get('scope'), current_path, used_bytes: 1000, quota_bytes: 50 * 1024 ** 3, items });
      }
      if (url.pathname === '/api/drive/move') {
        assert.deepEqual(Object.keys(body).sort(), ['paths', 'scope', 'target_dir']);
        assert.equal(body.scope, 'personal');
        assert.equal(body.target_dir, 'Destination');
        const results = body.paths.map((name) => name === state.moveFailure ? { path: name, ok: false, error: 'Destination rejected this file' } : { path: name, ok: true, rel_path: `Destination/${name}`, filename: name });
        state.items = state.items.filter((file) => !results.some((result) => result.path === file.rel_path && result.ok));
        return json({ results, succeeded: results.filter((result) => result.ok).length, failed: results.filter((result) => !result.ok).length });
      }
      if (url.pathname === '/api/drive/item' && request.method === 'DELETE') {
        const name = url.searchParams.get('path');
        if (name === state.deleteFailure) return json({ error: 'File is temporarily busy' }, 409);
        const entry = state.items.find(file => file.rel_path === name);
        if (entry) state.trash.push({ id: 'trash-' + state.trash.length, name: entry.name, original_path: entry.rel_path, is_dir: entry.is_dir, size: entry.size, deleted_at: 1, expires_at: 604801 });
        state.items = state.items.filter((file) => file.rel_path !== name);
        return json({ ok: true });
      }
      if (url.pathname === '/api/drive/download') {
        const name = url.searchParams.get('path');
        state.downloads.push({ path: name, scope: url.searchParams.get('scope'), inline: url.searchParams.get('inline'), range: request.headers.range });
        if (name === 'slow.txt') { hold(state.slow); return; }
        if (name === 'clip.webm') { response.writeHead(200, { 'Content-Type': 'video/webm' }); response.flushHeaders(); hold(); return; }
        if (name === 'document.pdf') {
          if (state.pdf === 'pending') { hold(state.pdfPending); return; }
          if (state.pdf === 'error') return json({ error: 'PDF is no longer available' }, 404);
          response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length, 'Content-Disposition': 'inline; filename="document.pdf"' }); return response.end(pdf);
        }
        const bytes = name === COVER ? png : name === 'song.wav' ? wav : Buffer.from(name === 'huge.log' ? 'x'.repeat(512 * 1024) : `Content of ${name}`);
        response.writeHead(200, { 'Content-Type': name === COVER ? 'image/png' : name === 'song.wav' ? 'audio/wav' : 'text/plain; charset=utf-8', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
        return response.end(bytes);
      }
      if (url.pathname.startsWith('/api/')) return json({ error: 'No isolated endpoint' }, 404);
      const file = path.resolve(dist, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\//, ''));
      assert.ok(file.startsWith(dist + path.sep)); assert.equal(await realpath(file), file);
      const type = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.html') ? 'text/html' : file.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream';
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); response.end(await readFile(file));
    } catch (error) { if (!response.headersSent) json({ error: error.message }, 500); else response.destroy(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser; let browserCdp; let page;
  try {
    browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
    const endpoint = await new Promise((resolve, reject) => {
      let text = ''; const timer = setTimeout(() => reject(new Error('Browser did not start')), 15000);
      browser.once('error', (error) => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', (chunk) => { text += chunk; const match = text.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    browserCdp = await connect(endpoint);
    await browserCdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: profile });
    const targets = await (await fetch(new URL(endpoint).origin.replace('ws:', 'http:') + '/json/list')).json();
    page = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await page.send('Page.enable'); await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','zh-CN');window.WebSocket=class{static OPEN=1;readyState=1;send(){}close(){}addEventListener(){}removeEventListener(){}};window.__previewFetches=[];window.__driveFetches=[];const nativeFetch=window.fetch;window.fetch=(input,options)=>{if(String(input).includes('/api/drive/'))window.__driveFetches.push({url:String(input),signal:options?.signal});if(String(input).includes('/api/drive/download')&&options?.signal)window.__previewFetches.push({url:String(input),signal:options.signal});return nativeFetch(input,window.__ignoreSearchAbort&&String(input).includes('/api/drive/search')?{...options,signal:undefined}:options)};` });
    const evaluate = async (expression) => {
      const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (expression, timeout = 12000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { try { if (await evaluate(expression)) return; } catch {} await pause(60); }
      throw new Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText.slice(0,10000)')}`);
    };
    const clickText = (text, scope = '') => evaluate(`(()=>{const element=[...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find(node=>node.textContent.trim()===${JSON.stringify(text)});if(!element)throw Error('Missing button: '+${JSON.stringify(text)});element.focus();element.click()})()`);
    const clickSelector = (selector) => evaluate(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});if(!element)throw Error('Missing element: '+${JSON.stringify(selector)});element.focus();element.click()})()`);
    const setInput = (selector, value) => evaluate(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(element,${JSON.stringify(value)});element.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    const key = async (value, modifiers = 0) => {
      const params = { key: value, code: value, windowsVirtualKeyCode: { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, Enter: 13, Escape: 27, Tab: 9 }[value], modifiers };
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(value === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    };
    const dialog = '[data-testid="drive-preview"]';
    const fresh = async () => {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
      const previousDocument = await evaluate('performance.timeOrigin');
      for (const response of state.held) response.destroy();
      state.slow = []; state.pdfPending = []; state.pdf = 'normal'; state.user = userA; state.loggedOut = false;
      state.items = initialItems(); state.publicItems = []; state.writes = []; state.downloads = []; state.moveFailure = ''; state.deleteFailure = ''; state.searches = []; state.searchHeld = []; state.holdSearch = false; state.searchFailure = false; state.archives = []; state.trash = []; state.holdTrash = false; state.trashHeld = []; state.trashFailure = false; state.restoreFailure = false; state.clearFailure = false;
      await page.send('Page.navigate', { url: origin });
      await waitFor(`performance.timeOrigin!==${previousDocument} && document.querySelector('[data-drive-select="move-a.txt"]')!==null`);
    };
    const open = async (name) => { await waitFor(`[...document.querySelectorAll('button')].some(node=>node.textContent.trim()===${JSON.stringify(name)})`); await clickText(name); await waitFor(`document.querySelector('${dialog} h3')?.textContent===${JSON.stringify(name)}`); };
    const selected = (name) => `[data-drive-select="${name}"]`;
    const selectPair = async () => { await clickSelector(selected('move-a.txt')); await clickSelector(selected('move-b.txt')); await waitFor(`document.querySelector('[data-testid="drive-selection-toolbar"]')!==null`); };
    const toolbarAction = (word) => clickSelector(`[data-testid="drive-selection-toolbar"] button[aria-label*="${word}"]`);
    const capture = async (name) => {
      await evaluate('document.fonts.ready.then(()=>undefined)');
      const destination = path.join(runtime, name);
      try { const metadata = await lstat(destination); assert.ok(metadata.isFile() && !metadata.isSymbolicLink()); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const screenshot = await page.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(destination, Buffer.from(screenshot.data, 'base64'));
    };

    await t.test('row actions keep one media action and accessible icons; the more menu supports keyboard and outside dismissal', async () => {
      await fresh();
      assert.equal(await evaluate(`(()=>{const row=document.querySelector('[data-drive-select="song.wav"]').closest('tr');const actions=row.lastElementChild;return actions.querySelectorAll('button').length===3&&!actions.innerText.includes('预览')&&actions.innerText.trim()==='送入 Applio'&&actions.querySelector('a[download]').getAttribute('aria-label')==='下载 song.wav'})()`), true);
      await clickSelector('[data-drive-more="notes.txt"]');
      await waitFor('document.querySelector("[data-drive-actions=\\"notes.txt\\"]")!==null');
      assert.equal(await evaluate('document.activeElement.dataset.driveAction'), 'move');
      await key('ArrowDown'); assert.equal(await evaluate('document.activeElement.dataset.driveAction'), 'rename');
      await key('End'); assert.equal(await evaluate('document.activeElement.dataset.driveAction'), 'delete');
      await key('Home'); assert.equal(await evaluate('document.activeElement.dataset.driveAction'), 'move');
      await key('ArrowUp'); assert.equal(await evaluate('document.activeElement.dataset.driveAction'), 'delete');
      await capture('drive-interface-desktop.png');
      await key('Escape');
      assert.equal(await evaluate(`document.querySelector('[role=menu]')===null&&document.activeElement.dataset.driveMore==='notes.txt'`), true);
      await key('ArrowDown'); await waitFor('document.querySelector("[role=menu]")!==null');
      const point = await evaluate(`(()=>{const rect=document.querySelector('[data-testid="drive-search"]').getBoundingClientRect();return{x:rect.left+rect.width/2,y:rect.top+rect.height/2}})()`);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
      await waitFor('document.querySelector("[role=menu]")===null');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true });
      assert.equal(await evaluate(`(()=>{const table=document.querySelector('[data-testid="drive-files"]');const row=document.querySelector('[data-drive-select="song.wav"]').closest('tr');const name=row.querySelector('button[title="song.wav"]');const actions=row.lastElementChild;return table.scrollWidth<=table.clientWidth&&table.parentElement.scrollWidth<=table.parentElement.clientWidth&&name.getBoundingClientRect().width>30&&name.getBoundingClientRect().left>=0&&actions.getBoundingClientRect().right<=innerWidth&&row.querySelector('button[aria-label="送入 Applio · song.wav"]')!==null})()`), true, 'Mobile rows must show filenames and actions together without horizontal scrolling');
      await evaluate(`document.querySelector('[data-drive-more="notes.txt"]').scrollIntoView({block:'center',inline:'nearest'})`);
      await pause(100);
      await clickSelector('[data-drive-more="notes.txt"]'); await waitFor('document.querySelector("[role=menu]")!==null');
      assert.equal(await evaluate(`(()=>{const rect=document.querySelector('[role=menu]').getBoundingClientRect();return rect.left>=0&&rect.right<=innerWidth&&rect.top>=0&&rect.bottom<=innerHeight})()`), true);
      await capture('drive-interface-314.png');
      await key('End'); assert.equal(await evaluate('document.activeElement.dataset.driveAction'), 'delete');
      await key('Enter');
      await waitFor('document.querySelector("[data-testid=drive-delete-confirm]")!==null');
      assert.match(await evaluate(`document.querySelector('[data-testid="drive-delete-confirm"]').innerText`), /7 天内可以恢复/);
      assert.equal(state.writes.length, 0);
      await key('Escape');
      assert.equal(await evaluate('document.activeElement.dataset.driveMore'), 'notes.txt');
    });

    await t.test('empty folders offer upload, searches show no matches, and friends cannot upload to the empty public area', async () => {
      await fresh();
      await setInput('[data-testid="drive-search"]', 'no-such-file');
      await waitFor('document.querySelector("[data-testid=drive-empty-search]")!==null');
      assert.equal(await evaluate('document.querySelector("[data-testid=drive-empty-upload]")===null'), true);
      await clickText('清除搜索', '[data-testid="drive-empty-search"]');
      state.items = [];
      const previous = await evaluate('performance.timeOrigin');
      await page.send('Page.reload', { ignoreCache: true });
      await waitFor(`performance.timeOrigin!==${previous}&&document.querySelector('[data-testid="drive-empty-upload"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="drive-empty-upload"]').innerText.includes('把文件拖到这里')&&!document.body.innerText.includes('支持直接拖拽')`), true);
      await capture('drive-empty-desktop.png');
      await evaluate(`window.__uploadChooserClicks=0;document.querySelector('input[type=file]').addEventListener('click',event=>{event.preventDefault();window.__uploadChooserClicks++})`);
      await clickText('选择文件', '[data-testid="drive-empty-upload"]');
      assert.equal(await evaluate('window.__uploadChooserClicks'), 1);
      assert.equal(state.writes.length, 0);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true });
      assert.equal(await evaluate(`(()=>{const panel=document.querySelector('[data-testid="drive-empty-upload"]');const rect=panel.getBoundingClientRect();return rect.left>=0&&rect.right<=innerWidth&&panel.scrollWidth<=panel.clientWidth})()`), true);
      await capture('drive-empty-314.png');
      await fresh();
      await clickSelector('button[title="退出登录"]'); await waitFor('document.querySelector("input[type=email]")!==null');
      await setInput('input[type=email]', userB.email); await setInput('input[type=password]', '123456');
      await evaluate('document.querySelector("input[type=password]").form.requestSubmit()');
      await waitFor(`document.body.innerText.includes('private-b.txt')`);
      await clickText('公共目录'); await waitFor('document.querySelector("[data-testid=drive-empty-public]")!==null');
      assert.equal(await evaluate(`document.querySelector('[data-testid="drive-empty-upload"]')===null&&document.querySelector('input[type=file]')===null&&document.querySelector('[data-drive-more]')===null`), true);
    });

    await t.test('recursive search debounces, filters by type, opens parent directories and retries failures', async () => {
      await fresh(); await pause(400); assert.equal(state.searches.length, 0, 'An empty all-types query uses the normal listing');
      await setInput('[data-testid="drive-search"]', 'n'); await pause(80); await setInput('[data-testid="drive-search"]', 'nes'); await pause(80); await setInput('[data-testid="drive-search"]', 'nested');
      await waitFor(`document.querySelector('[data-drive-location="Folder/nested-song.wav"]')!==null`);
      assert.deepEqual(state.searches, [{ scope: 'personal', query: 'nested', kind: 'all' }]);
      assert.equal(await evaluate(`document.querySelector('[data-drive-location="Folder/nested-song.wav"]').parentElement.textContent.trim()`), 'Folder');
      assert.equal(await evaluate(`document.body.innerText.includes('结果较多')`), true);
      await clickSelector('[data-drive-more="Folder/nested-song.wav"]'); await waitFor(`document.querySelector('[role="menu"]')!==null`);
      await clickSelector('[data-drive-action="move"]'); await waitFor(`document.querySelector('[data-testid="drive-move-picker"] [data-drive-target="Destination"]')!==null`);
      assert.equal(await evaluate(`[...document.querySelectorAll('[data-testid="drive-move-picker"] button')].find(node=>node.textContent==='移动到这里').disabled`), false, 'A recursive result can move to the current root when its own parent differs');
      await clickText('关闭', '[data-testid="drive-move-picker"]');
      await clickSelector('[data-drive-location="Folder/nested-song.wav"]');
      await waitFor(`document.querySelector('[data-drive-select="Folder/inside.txt"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="drive-search"]').value`), '');
      await setInput('[data-testid="drive-search"]', ''); await clickSelector('[data-testid="drive-search-type"]');
      await clickSelector('[role="option"][data-value="audio"]'); await waitFor(`document.querySelector('[data-drive-select="song.wav"]')!==null`);
      assert.deepEqual(state.searches.at(-1), { scope: 'personal', query: '', kind: 'audio' });
      assert.equal(await evaluate(`document.querySelector('[data-drive-select="notes.txt"]')===null`), true);
      state.searchFailure = true; await setInput('[data-testid="drive-search"]', 'failure'); await waitFor(`document.querySelector('[role="alert"]')?.innerText.includes('Search unavailable')`);
      state.searchFailure = false; await clickText('重试'); await waitFor(`document.querySelector('[data-testid="drive-empty-search"]')!==null`);
    });

    await t.test('scope changes discard delayed search responses even when fetch abort is ignored', async () => {
      await fresh(); await evaluate('window.__ignoreSearchAbort=true'); state.holdSearch = true; await setInput('[data-testid="drive-search"]', 'nested');
      for (const end = Date.now() + 12000; !state.searchHeld.length && Date.now() < end;) await pause(40);
      assert.equal(state.searchHeld.length, 1); const previous = state.searchHeld.shift();
      state.holdSearch = false; await clickText('公共目录'); await waitFor(`document.querySelector('[data-testid="drive-empty-upload"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="drive-search"]').value`), '');
      assert.equal(await evaluate(`window.__driveFetches.find(item=>item.url.includes('/search?')).signal.aborted`), true);
      if (!previous.response.destroyed) { previous.response.writeHead(200, { 'Content-Type': 'application/json' }); previous.response.end(JSON.stringify(previous.result)); }
      await pause(100); assert.equal(await evaluate(`document.querySelector('[data-drive-location="Folder/nested-song.wav"]')===null`), true);
      for (const locale of ['en', 'zh-CN']) { await clickSelector(`button[lang="${locale}"]`); await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true }); assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true); }
    });

    await t.test('a delayed private search cannot reappear after another account signs in', async () => {
      await fresh(); await evaluate('window.__ignoreSearchAbort=true'); state.holdSearch = true; await setInput('[data-testid="drive-search"]', 'nested');
      for (const end = Date.now() + 12000; !state.searchHeld.length && Date.now() < end;) await pause(40);
      assert.equal(state.searchHeld.length, 1); const previous = state.searchHeld.shift(); state.holdSearch = false;
      await clickSelector('button[title="退出登录"]'); await waitFor('document.querySelector("input[type=email]")!==null');
      await setInput('input[type=email]', userB.email); await setInput('input[type=password]', '123456'); await evaluate('document.querySelector("input[type=password]").form.requestSubmit()'); await waitFor(`document.querySelector('[data-drive-select="private-b.txt"]')!==null`);
      assert.equal(await evaluate(`window.__driveFetches.find(item=>item.url.includes('/search?')).signal.aborted`), true);
      if (!previous.response.destroyed) { previous.response.writeHead(200, { 'Content-Type': 'application/json' }); previous.response.end(JSON.stringify(previous.result)); }
      await pause(100); assert.equal(await evaluate(`document.body.innerText.includes('nested-song.wav')`), false);
    });

    await t.test('preview navigation uses the full directory and skips folders and unsupported files', async () => {
      await fresh();
      await setInput('[data-testid="drive-search"]', 'cover');
      await open(COVER);
      assert.equal(await evaluate(`document.activeElement.getAttribute('aria-label')`), '关闭');
      await key('Tab', 8);
      assert.equal(await evaluate('document.activeElement.tagName'), 'A');
      await key('Tab');
      assert.equal(await evaluate(`document.activeElement.getAttribute('aria-label')`), '关闭');
      assert.equal(await evaluate(`document.querySelector('${dialog} button[aria-label="上一项"]').disabled`), true);
      await key('ArrowRight'); await waitFor(`document.querySelector('${dialog} h3')?.textContent==='song.wav'`);
      await key('ArrowRight'); await waitFor(`document.querySelector('${dialog} h3')?.textContent==='clip.webm'`);
      await key('ArrowRight'); await waitFor(`document.querySelector('${dialog} h3')?.textContent==='document.pdf'`);
      await key('ArrowRight'); await waitFor(`document.querySelector('${dialog} h3')?.textContent==='notes.txt'`);
      await key('ArrowLeft'); await waitFor(`document.querySelector('${dialog} h3')?.textContent==='document.pdf'`);
      await key('Escape'); await waitFor(`document.querySelector('${dialog}')===null`);
      assert.equal(await evaluate('document.activeElement.textContent.trim()'), COVER);
    });

    await t.test('a real PDF loads in the browser and failed or stalled previews offer an actual download', async () => {
      await fresh(); await open('document.pdf');
      await waitFor(`document.querySelector('${dialog} iframe')!==null && document.querySelector('${dialog} [role="status"]')===null && document.querySelector('${dialog} [role="alert"]')===null`);
      assert.ok(state.downloads.some((request) => request.path === 'document.pdf' && request.inline === '1'));
      assert.equal(await evaluate(`(()=>{const frame=document.querySelector('${dialog} iframe');const rect=frame.getBoundingClientRect();const doc=frame.contentDocument;return rect.width>0&&rect.height>0&&(!doc||doc.contentType==='application/pdf'||!!doc.querySelector('embed[type="application/pdf"],object[type="application/pdf"]'))})()`), true, 'The native PDF viewer must load rather than show the download fallback');
      await fresh(); state.pdf = 'pending';
      await open('document.pdf'); await waitFor(`document.querySelector('${dialog} iframe')!==null`);
      const source = new URL(await evaluate(`document.querySelector('${dialog} iframe').src`));
      assert.equal(source.origin, origin); assert.equal(source.pathname, '/api/drive/download');
      assert.deepEqual(Object.fromEntries(source.searchParams), { scope: 'personal', path: 'document.pdf', inline: '1' });
      assert.equal(await evaluate(`document.querySelector('${dialog} iframe').title`), 'PDF 预览：document.pdf');
      await waitFor(`document.querySelector('${dialog} [role="alert"]')!==null`, 18000);
      assert.equal(await evaluate(`document.querySelector('${dialog} iframe')===null`), true);
      const fallback = new URL(await evaluate(`document.querySelector('${dialog} [role="alert"] a').href`));
      assert.equal(fallback.searchParams.get('path'), 'document.pdf'); assert.equal(fallback.searchParams.has('inline'), false);
      await fresh(); state.pdf = 'error'; await open('document.pdf');
      await waitFor(`document.querySelector('${dialog} [role="alert"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('${dialog} [role="alert"] a').download`), 'document.pdf');
    });

    await t.test('switching previews stops the previous audio and detaches old media sources', async () => {
      await fresh(); await open('song.wav');
      await waitFor(`document.querySelector('${dialog} audio')?.readyState>0`);
      await evaluate(`window.__oldAudio=document.querySelector('${dialog} audio');__oldAudio.muted=true;__oldAudio.play()`);
      assert.equal(await evaluate('__oldAudio.paused'), false);
      await key('ArrowRight'); await waitFor(`document.querySelector('${dialog} video')!==null`);
      assert.deepEqual(await evaluate('[__oldAudio.isConnected,__oldAudio.paused,__oldAudio.getAttribute("src")]'), [false, true, null]);
      await evaluate(`void(window.__oldVideo=document.querySelector('${dialog} video'))`);
      await key('ArrowRight'); await waitFor(`document.querySelector('${dialog} h3')?.textContent==='document.pdf'`);
      assert.deepEqual(await evaluate('[__oldVideo.isConnected,__oldVideo.paused,__oldVideo.getAttribute("src")]'), [false, true, null]);
    });

    await t.test('text preview is bounded, cancels old requests and keeps content through locale changes at 314px', async () => {
      await fresh(); await open('huge.log'); await waitFor(`document.querySelector('${dialog} pre')?.textContent.length===262144`);
      assert.ok(state.downloads.some((request) => request.path === 'huge.log' && request.range === 'bytes=0-262143'));
      assert.equal(await evaluate(`document.querySelector('${dialog}').innerText.includes('256 KB')`), true);
      await evaluate(`void(window.__oldPre=document.querySelector('${dialog} pre'))`);
      await clickSelector('button[lang="en"]'); await waitFor(`document.querySelector('${dialog} button[aria-label="Next file"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('${dialog} pre')===__oldPre && __oldPre.textContent.length===262144`), true);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true });
      assert.equal(await evaluate(`document.documentElement.scrollWidth<=innerWidth && [...document.querySelectorAll('${dialog} header a,${dialog} header button')].every(node=>{const rect=node.getBoundingClientRect();return rect.left>=0&&rect.right<=innerWidth})`), true);
      await clickSelector('button[lang="zh-CN"]'); await waitFor(`document.querySelector('${dialog} button[aria-label="下一项"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('${dialog}').scrollWidth<=document.querySelector('${dialog}').clientWidth`), true);
      await key('Escape');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
      await open('slow.txt'); await waitFor('window.__previewFetches.some(request=>request.url.includes("slow.txt"))');
      await key('ArrowRight'); await waitFor(`document.querySelector('${dialog} pre')?.textContent==='Content of move-a.txt'`);
      assert.equal(await evaluate('window.__previewFetches.filter(request=>request.url.includes("slow.txt")).every(request=>request.signal.aborted)'), true);
      for (const response of state.slow) if (!response.destroyed) { response.writeHead(200, { 'Content-Type': 'text/plain' }); response.end('Old private preview must not return'); }
      await pause(100);
      assert.equal(await evaluate(`document.querySelector('${dialog} pre').textContent`), 'Content of move-a.txt');
    });

    await t.test('delete and move can be cancelled without sending write requests', async () => {
      await fresh(); await clickSelector('[data-testid="drive-select-all"]');
      assert.equal(await evaluate('[...document.querySelectorAll("[data-drive-select]")].every(input=>input.checked)'), true);
      await clickSelector('[data-testid="drive-select-all"]');
      assert.equal(await evaluate('[...document.querySelectorAll("[data-drive-select]")].some(input=>input.checked)'), false);
      await selectPair(); await toolbarAction('删除');
      await waitFor('document.querySelector("[data-testid=drive-delete-confirm]")!==null');
      assert.equal(state.writes.length, 0);
      await clickText('关闭', '[data-testid="drive-delete-confirm"]');
      assert.equal(state.writes.length, 0); assert.equal(await evaluate(`document.querySelector('${selected('move-a.txt')}').checked`), true);
      await toolbarAction('移动'); await waitFor(`document.querySelector('[data-testid="drive-move-picker"] [data-drive-target="Destination"]')!==null`);
      await clickSelector('[data-drive-target="Destination"]');
      await waitFor(`document.querySelector('[data-drive-target="Destination/Nested"]')!==null`);
      await clickText('关闭', '[data-testid="drive-move-picker"]');
      assert.equal(state.writes.length, 0);
    });

    await t.test('deleting another row preserves the files already selected for a later operation', async () => {
      await fresh(); await selectPair();
      await clickSelector('[data-drive-more="notes.txt"]'); await waitFor('document.querySelector("[role=menu]")!==null');
      await clickSelector('[data-drive-actions="notes.txt"] [data-drive-action=delete]');
      await waitFor('document.querySelector("[data-testid=drive-delete-confirm]")!==null');
      await clickText('移到回收站', '[data-testid="drive-delete-confirm"]');
      await waitFor(`document.querySelector('[data-testid="drive-delete-confirm"]')===null&&document.querySelector('[data-drive-select="notes.txt"]')===null`);
      assert.deepEqual(state.writes.filter((entry) => entry.path === '/api/drive/item').map((entry) => entry.query.path), ['notes.txt']);
      assert.equal(await evaluate(`document.querySelector('${selected('move-a.txt')}').checked&&document.querySelector('${selected('move-b.txt')}').checked`), true, 'A row action must preserve selections which did not participate');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true });
      await toolbarAction('移动'); await waitFor('document.querySelector("[data-drive-target=Destination]")!==null');
      assert.equal(await evaluate(`(()=>{const panel=document.querySelector('[data-testid="drive-move-picker"]');const rect=panel.getBoundingClientRect();return rect.left>=0&&rect.right<=innerWidth&&panel.scrollWidth<=panel.clientWidth})()`), true);
      await evaluate('document.fonts.ready.then(()=>undefined)');
      const screenshotPath = path.join(runtime, 'drive-experience-review-314.png');
      try { const metadata = await lstat(screenshotPath); assert.ok(metadata.isFile() && !metadata.isSymbolicLink()); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const screenshot = await page.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'));
      await clickText('关闭', '[data-testid="drive-move-picker"]');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    });

    await t.test('a partial move reports failures, keeps them selected and retries only failed files', async () => {
      await fresh(); state.moveFailure = 'move-b.txt'; await selectPair(); await toolbarAction('移动');
      await waitFor(`document.querySelector('[data-testid="drive-move-picker"] [data-drive-target="Destination"]')!==null`);
      await clickSelector('[data-drive-target="Destination"]'); await waitFor(`document.querySelector('[data-drive-target="Destination/Nested"]')!==null`);
      await clickText('移动到这里', '[data-testid="drive-move-picker"]');
      await waitFor('document.querySelector("[data-testid=drive-operation-results]")?.textContent.includes("Destination rejected this file")');
      assert.deepEqual(state.writes.filter((entry) => entry.path === '/api/drive/move').map((entry) => entry.body), [{ scope: 'personal', paths: ['move-a.txt', 'move-b.txt'], target_dir: 'Destination' }]);
      assert.equal(await evaluate(`document.querySelector('${selected('move-b.txt')}').checked`), true);
      assert.equal(await evaluate(`document.querySelector('${selected('move-a.txt')}')?.checked||false`), false);
      state.moveFailure = ''; await clickText('移动到这里', '[data-testid="drive-move-picker"]');
      await waitFor('document.querySelector("[data-testid=drive-move-picker]")===null');
      assert.deepEqual(state.writes.filter((entry) => entry.path === '/api/drive/move').map((entry) => entry.body.paths), [['move-a.txt', 'move-b.txt'], ['move-b.txt']]);
      assert.equal(await evaluate('document.querySelector("[data-testid=drive-selection-toolbar]")===null'), true);
    });

    await t.test('partial delete preserves the failed selection and changing directories clears it', async () => {
      await fresh(); state.deleteFailure = 'move-b.txt'; await selectPair(); await toolbarAction('删除');
      await waitFor('document.querySelector("[data-testid=drive-delete-confirm]")!==null');
      await clickText('移到回收站', '[data-testid="drive-delete-confirm"]');
      await waitFor('document.querySelector("[data-testid=drive-operation-results]")?.textContent.includes("File is temporarily busy")');
      assert.deepEqual(state.writes.filter((entry) => entry.path === '/api/drive/item').map((entry) => entry.query.path), ['move-a.txt', 'move-b.txt']);
      assert.equal(await evaluate(`document.querySelector('${selected('move-b.txt')}').checked`), true);
      await clickText('关闭', '[data-testid="drive-delete-confirm"]');
      await clickText('Folder'); await waitFor(`document.querySelector('[data-drive-select="Folder/inside.txt"]')!==null`);
      assert.equal(await evaluate('document.querySelector("[data-testid=drive-selection-toolbar]")===null'), true);
    });

    await t.test('a ZIP selection removes descendants of selected folders and retains similarly named siblings', async () => {
      await fresh(); state.items.push(item('match', 0, true, 'parent/match'), item('match.wav', 10, false, 'parent/match/match.wav'), item('match-extra.wav', 10, false, 'parent/match-extra.wav'));
      await setInput('[data-testid="drive-search"]', 'match'); await waitFor(`document.querySelector('[data-drive-select="parent/match/match.wav"]')!==null`);
      await clickSelector('[data-testid="drive-select-all"]');
      const zip = new URL(await evaluate(`document.querySelector('[data-testid="drive-archive-selected"]').href`));
      assert.equal(zip.searchParams.get('scope'), 'personal');
      assert.deepEqual(JSON.parse(zip.searchParams.get('paths')), ['parent/match', 'parent/match-extra.wav'], 'A folder covers only descendants below its complete root-relative path');
    });

    await t.test('folder and multiple-file ZIPs use native downloads; public friends can select without write controls', async () => {
      await fresh();
      const folder = new URL(await evaluate(`document.querySelector('a[aria-label="打包下载 Folder"]').href`));
      assert.equal(folder.pathname, '/api/drive/archive'); assert.deepEqual(JSON.parse(folder.searchParams.get('paths')), ['Folder']);
      await selectPair(); const zip = new URL(await evaluate(`document.querySelector('[data-testid="drive-archive-selected"]').href`));
      assert.equal(zip.searchParams.get('scope'), 'personal'); assert.deepEqual(JSON.parse(zip.searchParams.get('paths')), ['move-a.txt', 'move-b.txt']);
      const before = await evaluate('performance.timeOrigin'); await clickSelector('[data-testid="drive-archive-selected"]');
      for (const end = Date.now() + 12000; !state.archives.length && Date.now() < end;) await pause(40);
      assert.deepEqual(state.archives, [{ scope: 'personal', paths: ['move-a.txt', 'move-b.txt'] }]);
      assert.equal(await evaluate('performance.timeOrigin'), before);
      assert.equal(await evaluate(`window.__driveFetches.some(item=>item.url.includes('/archive?'))`), false, 'ZIP bytes must not be buffered through fetch');
      await clickSelector(selected('move-b.txt')); assert.equal(new URL(await evaluate(`document.querySelector('[data-testid="drive-archive-selected"]').href`)).pathname, '/api/drive/download');
      state.items = Array.from({ length: 101 }, (_, index) => item('batch-' + index + '.txt'));
      await page.send('Page.reload', { ignoreCache: true }); await waitFor(`document.querySelector('[data-drive-select="batch-100.txt"]')!==null`); await clickSelector('[data-testid="drive-select-all"]');
      assert.equal(await evaluate(`document.querySelector('[data-testid="drive-archive-selected"]').getAttribute('href')===null&&document.querySelector('[data-testid="drive-archive-selected"]').getAttribute('aria-disabled')==='true'&&document.querySelector('[data-testid="drive-archive-selected"]').title==='每次最多打包 100 项'`), true, 'Too many roots cannot produce an invalid archive link');
      await clickSelector('button[title="退出登录"]'); await waitFor('document.querySelector("input[type=email]")!==null');
      await setInput('input[type=email]', userB.email); await setInput('input[type=password]', '123456'); await evaluate('document.querySelector("input[type=password]").form.requestSubmit()'); await waitFor(`document.body.innerText.includes('private-b.txt')`);
      state.publicItems = [item('public one.txt'), item('公共 & two.txt')]; await clickText('公共目录'); await waitFor(`document.querySelector('[data-drive-select="public one.txt"]')!==null`);
      await clickSelector('[data-testid="drive-select-all"]');
      assert.equal(await evaluate(`document.querySelector('[data-drive-more]')===null&&document.querySelector('[data-testid="drive-trash-tab"]')===null&&document.querySelector('[data-testid="drive-selection-toolbar"] button[aria-label*="移动"]')===null`), true);
      const publicZip = new URL(await evaluate(`document.querySelector('[data-testid="drive-archive-selected"]').href`));
      assert.deepEqual(JSON.parse(publicZip.searchParams.get('paths')), ['public one.txt', '公共 & two.txt']); assert.equal(publicZip.searchParams.get('scope'), 'public');
      for (const locale of ['en', 'zh-CN']) { await clickSelector(`button[lang="${locale}"]`); await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true }); assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true); }
    });

    await t.test('soft deletion and restore use the numbered result; permanent deletion always confirms', async () => {
      await fresh(); await selectPair(); await toolbarAction('删除'); await waitFor(`document.querySelector('[data-testid="drive-delete-confirm"]')!==null`);
      await clickText('移到回收站', '[data-testid="drive-delete-confirm"]'); await waitFor(`document.querySelector('[data-testid="drive-delete-confirm"]')===null`);
      assert.equal(state.trash.length, 2);
      await clickSelector('[data-testid="drive-trash-tab"]'); await waitFor(`document.querySelector('[data-trash-id="trash-0"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="drive-search"]')===null&&document.querySelector('input[type=file]')===null&&document.querySelector('[data-testid="drive-files"]')===null`), true);
      state.restoreFailure = true; await clickSelector('[data-trash-restore="trash-0"]'); await waitFor(`document.body.innerText.includes('Restore temporarily unavailable')`);
      assert.equal(state.trash.length, 2); state.restoreFailure = false; state.clearFailure = false; await clickSelector('[data-trash-restore="trash-0"]');
      await waitFor(`document.querySelector('[data-drive-select="Destination/move-a(1).txt"]')!==null`);
      assert.equal(await evaluate(`document.body.innerText.includes('已恢复 move-a(1).txt')`), true);
      assert.deepEqual(state.writes.filter(entry => entry.path.endsWith('/restore')).map(entry => entry.body), [{ scope: 'personal' }, { scope: 'personal' }]);
      await clickSelector('[data-testid="drive-trash-tab"]'); await waitFor(`document.querySelector('[data-trash-id="trash-1"]')!==null`);
      const before = state.writes.length; await clickSelector('[data-trash-delete="trash-1"]'); await waitFor(`document.querySelector('[data-testid="drive-trash-confirm"]')!==null`);
      await clickText('关闭', '[data-testid="drive-trash-confirm"]'); assert.equal(state.writes.length, before);
      await clickSelector('[data-trash-delete="trash-1"]'); await waitFor(`document.querySelector('[data-testid="drive-trash-confirm"]')!==null`); await clickText('删除', '[data-testid="drive-trash-confirm"]');
      await waitFor(`document.body.innerText.includes('回收站是空的')`); assert.equal(state.trash.length, 0);
    });

    await t.test('trash failures retry, clearing confirms, and late responses cannot return after leaving', async () => {
      await fresh(); state.trash = [{ id: 'old', name: 'private-old.txt', original_path: 'deep/private-old.txt', is_dir: false, size: 10, deleted_at: 1, expires_at: 604801 }];
      state.trashFailure = true; await clickSelector('[data-testid="drive-trash-tab"]'); await waitFor(`document.querySelector('[data-testid="drive-trash"] [role="alert"]')!==null`);
      state.trashFailure = false; await clickText('重试', '[data-testid="drive-trash"] [role="alert"]'); await waitFor(`document.querySelector('[data-trash-id="old"]')!==null`);
      for (const locale of ['en', 'zh-CN']) { await clickSelector(`button[lang="${locale}"]`); await page.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 740, deviceScaleFactor: 1, mobile: true }); assert.equal(await evaluate(`document.documentElement.scrollWidth<=innerWidth&&document.querySelector('[data-testid="drive-trash"]').scrollWidth<=document.querySelector('[data-testid="drive-trash"]').clientWidth`), true); }
      await clickSelector('[data-testid="drive-trash-clear"]'); await waitFor(`document.querySelector('[data-testid="drive-trash-confirm"]')!==null`); await clickText('关闭', '[data-testid="drive-trash-confirm"]'); assert.equal(state.trash.length, 1);
      state.trash.push({ ...state.trash[0], id: 'busy', name: 'busy.txt', original_path: 'busy.txt' }); state.clearFailure = true;
      await clickSelector('[data-testid="drive-trash-clear"]'); await waitFor(`document.querySelector('[data-testid="drive-trash-confirm"]')!==null`); await clickText('删除', '[data-testid="drive-trash-confirm"]');
      await waitFor(`document.querySelector('[data-testid="drive-trash-confirm"] [role="alert"]')?.innerText.includes('Some items are busy')&&document.querySelector('[data-trash-id="old"]')===null&&document.querySelector('[data-trash-id="busy"]')!==null`);
      state.clearFailure = false; await clickText('删除', '[data-testid="drive-trash-confirm"]'); await waitFor(`document.body.innerText.includes('回收站是空的')`); assert.equal(state.trash.length, 0);
      await clickSelector('[data-testid="drive-files-tab"]'); await waitFor(`document.querySelector('[data-testid="drive-files"]')!==null`);
      await evaluate(`(()=>{const previousFetch=window.fetch;window.fetch=(input,options)=>previousFetch(input,String(input).includes('/api/drive/trash')?{...options,signal:undefined}:options)})()`);
      state.holdTrash = true; await clickSelector('[data-testid="drive-trash-tab"]');
      for (const end = Date.now() + 12000; !state.trashHeld.length && Date.now() < end;) await pause(40);
      assert.equal(state.trashHeld.length, 1); await clickSelector('[data-testid="drive-files-tab"]'); await waitFor(`document.querySelector('[data-testid="drive-files"]')!==null`);
      for (const entry of state.trashHeld) if (!entry.response.destroyed) { entry.response.writeHead(200, { 'Content-Type': 'application/json' }); entry.response.end(JSON.stringify({ items: [{ id: 'late', name: 'late-private.txt', original_path: 'late-private.txt', size: 1, is_dir: false, expires_at: 604801, deleted_at: 1 }], retention_days: 7 })); }
      await pause(100); assert.equal(await evaluate(`document.body.innerText.includes('late-private.txt')`), false);
    });

    await t.test('trash scope and account changes reject late private lists without relying on fetch abort', async () => {
      await fresh(); state.trash = [{ id: 'private', name: 'private-trash.txt', original_path: 'private-trash.txt', is_dir: false, size: 1, deleted_at: 1, expires_at: 604801 }];
      await evaluate(`(()=>{const previousFetch=window.fetch;window.fetch=(input,options)=>previousFetch(input,String(input).includes('/api/drive/trash')?{...options,signal:undefined}:options)})()`);
      state.holdTrash = true; await clickSelector('[data-testid="drive-trash-tab"]');
      for (const end = Date.now() + 12000; !state.trashHeld.length && Date.now() < end;) await pause(40);
      assert.equal(state.trashHeld.length, 1); const privateList = state.trashHeld.shift();
      state.holdTrash = false; state.trash = []; await clickText('公共目录'); await waitFor(`document.querySelector('[data-testid="drive-empty-upload"]')!==null`);
      await clickSelector('[data-testid="drive-trash-tab"]'); await waitFor(`document.body.innerText.includes('回收站是空的')`);
      assert.equal(privateList.response.destroyed, false); privateList.response.writeHead(200, { 'Content-Type': 'application/json' }); privateList.response.end(JSON.stringify(privateList.result));
      await pause(100); assert.equal(await evaluate(`document.body.innerText.includes('private-trash.txt')`), false);
      await clickSelector('[data-testid="drive-files-tab"]'); await waitFor(`document.querySelector('[data-testid="drive-files"]')!==null`); state.holdTrash = true; await clickSelector('[data-testid="drive-trash-tab"]');
      for (const end = Date.now() + 12000; !state.trashHeld.length && Date.now() < end;) await pause(40);
      assert.equal(state.trashHeld.length, 1); const oldAccountList = state.trashHeld.shift(); state.holdTrash = false;
      await clickSelector('button[title="退出登录"]'); await waitFor('document.querySelector("input[type=email]")!==null');
      await setInput('input[type=email]', userB.email); await setInput('input[type=password]', '123456'); await evaluate('document.querySelector("input[type=password]").form.requestSubmit()'); await waitFor(`document.querySelector('[data-drive-select="private-b.txt"]')!==null`);
      assert.equal(oldAccountList.response.destroyed, false); oldAccountList.response.writeHead(200, { 'Content-Type': 'application/json' }); oldAccountList.response.end(JSON.stringify(privateList.result));
      await pause(100); assert.equal(await evaluate(`document.querySelector('[data-testid="drive-trash"]')===null&&!document.body.innerText.includes('private-trash.txt')`), true);
      await clickText('公共目录'); await waitFor(`document.querySelector('[data-testid="drive-empty-public"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="drive-trash-tab"]')===null`), true);
    });

    await t.test('logout aborts an open preview and the next account receives no previous selection or content', async () => {
      await fresh(); await clickSelector(selected('move-a.txt')); await open('slow.txt');
      await waitFor('window.__previewFetches.some(request=>request.url.includes("slow.txt"))');
      await clickSelector('button[title="退出登录"]'); await waitFor('document.querySelector("input[type=password]")!==null');
      assert.equal(await evaluate('window.__previewFetches.filter(request=>request.url.includes("slow.txt")).every(request=>request.signal.aborted)'), true);
      assert.equal(await evaluate(`document.querySelector('${dialog}')===null`), true);
      await setInput('input[type=email]', userB.email); await setInput('input[type=password]', '123456');
      await evaluate('document.querySelector("input[type=password]").form.requestSubmit()');
      await waitFor(`document.querySelector('[data-drive-select="private-b.txt"]')!==null`);
      assert.equal(await evaluate(`document.querySelector('${dialog}')===null&&document.querySelector('[data-testid="drive-selection-toolbar"]')===null&&!document.body.innerText.includes('Old private preview must not return')`), true);
      assert.equal(state.user.email, userB.email);
    });
  } finally {
    for (const response of state.held) response.destroy();
    page?.close();
    if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
    if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    const resolved = await realpath(profile);
    assert.ok(path.dirname(resolved) === runtime && path.basename(resolved).startsWith('drive-experience-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
