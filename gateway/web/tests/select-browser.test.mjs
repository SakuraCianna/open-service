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
async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  let next = 0; const pending = new Map(), listeners = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const request = pending.get(message.id); pending.delete(message.id);
      message.error ? request?.reject(Error(message.error.message)) : request?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => { for (const request of pending.values()) request.reject(Error('Browser closed')); pending.clear(); });
  return { send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    on(method, handler) { listeners.set(method, [...(listeners.get(method) || []), handler]); }, close() { socket.close(); } };
}

test('shared Select uses a real listbox, keyboard and responsive placement and submits the chosen MP3 bitrate', { timeout: 90000 }, async t => {
  assert.ok(browserPath, 'Use Docker Chromium');
  assert.equal(await realpath(project), project);
  let runtime = project;
  for (const part of ['target', 'frontend-tests']) {
    runtime = path.join(runtime, part);
    try { const meta = await lstat(runtime); assert.ok(meta.isDirectory() && !meta.isSymbolicLink()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await mkdir(runtime); }
    assert.equal(await realpath(runtime), runtime);
  }
  const profile = await mkdtemp(path.join(runtime, 'select-'));
  const environment = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(key => [key, process.env[key]]));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = profile;
  const fixturePath = path.join(web, '__select_fixture__.tsx');
  const fixture = `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{Select}from'/src/components/Select';import{DialogFrame}from'/src/components/ConfirmDialog';import{DownloaderView}from'/src/components/DownloaderView';import{useDownloadTasks}from'/src/hooks/useDownloadTasks';import{changeLocale,useLocale}from'/src/i18n';import'/src/index.css';
    window.__locale=changeLocale;window.__notices=[];
    function Controls(){const locale=useLocale();const[value,setValue]=useState('');const[dialog,setDialog]=useState(false);const[disabled,setDisabled]=useState(false);window.__disabled=setDisabled;return <><form id="choice-form" className="p-4"><div id="clipped" style={{overflow:'hidden',height:48}}><Select name="choice" data-testid="choice" aria-label={locale==='en'?'Choose item':'选择项目'} className="w-full rounded-xl px-3 py-2" value={value} disabled={disabled} onChange={e=>setValue(e.target.value)}><option value="" disabled>{locale==='en'?'Choose an item':'请选择'}</option><option value="alpha">Alpha</option><option value="beta" disabled>Beta</option><option value="charlie">Charlie</option>{Array.from({length:30},(_,i)=><option key={i} value={'item'+i}>{'Item '+String(i+1).padStart(2,'0')+(i===29?' — a long filename that must wrap inside the viewport':'')}</option>)}</Select></div><button type="button" id="after-choice">After</button><button type="button" id="dialog-open" onClick={()=>setDialog(true)}>Dialog</button></form>{dialog&&<DialogFrame title="Dialog fixture" busy={false} onClose={()=>setDialog(false)} testId="select-dialog"><Select data-testid="dialog-choice" aria-label="Dialog choice" value={value} onChange={e=>setValue(e.target.value)} className="w-full rounded-xl px-3 py-2"><option value="">Choose</option><option value="alpha">Alpha</option></Select><button id="dialog-after">After dialog choice</button></DialogFrame>}<div style={{height:1200}}/></>}
    function Fixture(){const[view,setView]=useState('controls');window.__view=setView;const controller=useDownloadTasks({accountKey:'select',userEmail:'select@example.invalid',enabled:view==='downloader',notify:(type,text)=>window.__notices.push({type,text})});return <main>{view==='controls'?<><Controls/><button id="outside" style={{position:'fixed',bottom:16,right:16}}>Outside</button></>:<DownloaderView userEmail="select@example.invalid" controller={controller} onOpenDriveFolder={()=>{}} onUseUVR={()=>{}} onWatchVideo={()=>{}}/>}</main>};createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);`;
  const requests = [], errors = [];
  const server = await createServer({ configFile: false, root: web, plugins: [react(), tailwindcss(), {
    name: 'select-fixture', resolveId(id) { if (id === '/__select_fixture__.tsx') return fixturePath; }, load(id) { if (id === fixturePath) return fixture; },
    configureServer(vite) { vite.middlewares.use(async (request, response, next) => {
      if (request.url === '/api/downloader/tasks') {
        response.setHeader('Content-Type', 'application/json');
        if (request.method === 'GET') return response.end('[]');
        let body = ''; for await (const chunk of request) body += chunk;
        requests.push(JSON.parse(body));
        return response.end(JSON.stringify({ id: 'chosen', user_email: 'select@example.invalid', ...requests.at(-1), status: 'queued', created_at: 1, progress_msg: 'queued', output_file: null }));
      }
      if (request.url !== '/__select') return next();
      response.setHeader('Content-Type', 'text/html');
      response.end(await vite.transformIndexHtml('/__select', '<!doctype html><html><body><div id="root"></div><script type="module" src="/__select_fixture__.tsx"></script></body></html>'));
    }); },
  }], cacheDir: path.join(profile, 'vite'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  let browser, browserCdp, page;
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
    await page.send('Page.enable'); await page.send('Runtime.enable');
    page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','zh-CN')` });
    const evaluate = async expression => { const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result.value; };
    const wait = async expression => { for (const end = Date.now() + 12000; Date.now() < end;) { if (await evaluate(expression)) return; await pause(40); } throw Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`); };
    const click = async selector => {
      const point = await evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node)throw Error('Missing control');node.scrollIntoView({block:'nearest'});const r=node.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    };
    const key = async (key, code = key) => {
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: ({ Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35, ' ': 32 })[key] });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
    };
    const choice = '[data-testid="choice"]';
    const active = () => evaluate(`document.getElementById(document.querySelector('${choice}').getAttribute('aria-activedescendant'))?.getAttribute('data-value')`);
    const opened = () => wait(`document.querySelector('[role="listbox"]')!==null`);
    const closed = () => wait(`document.querySelector('[role="listbox"]')===null`);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: origin + '/__select' }); await wait(`document.querySelector('${choice}')!==null`);

    await t.test('placeholder, disabled choices, keyboard, focus and form values', async () => {
      assert.equal(await evaluate(`document.querySelector('${choice}').textContent`), '请选择');
      await click(choice); await opened();
      assert.equal(await evaluate(`document.querySelector('[role="listbox"]').parentElement===document.body`), true);
      assert.equal(await active(), 'alpha');
      await key('ArrowDown'); assert.equal(await active(), 'charlie', 'Keyboard skips the disabled option');
      await key('End'); assert.equal(await active(), 'item29');
      await key('Home'); assert.equal(await active(), 'alpha');
      await key('c', 'KeyC'); assert.equal(await active(), 'charlie');
      await key('Enter'); await closed();
      assert.equal(await evaluate(`new FormData(document.querySelector('#choice-form')).get('choice')`), 'charlie');
      assert.equal(await evaluate(`document.activeElement===document.querySelector('${choice}')`), true);
      await key(' '); await opened(); await click('[role="option"][data-value="beta"]');
      assert.equal(await evaluate(`document.querySelector('${choice}').value`), 'charlie');
      await key('Escape'); await closed(); assert.equal(await evaluate(`document.activeElement===document.querySelector('${choice}')`), true);
      await click(choice); await opened(); await key('Tab'); await closed();
      assert.equal(await evaluate(`document.activeElement.id`), 'after-choice');
      await evaluate('window.__disabled(true)'); await wait(`document.querySelector('${choice}').disabled`);
      await click(choice); await closed(); await evaluate('window.__disabled(false)');
      await click('#dialog-open'); await wait(`document.querySelector('[data-testid="select-dialog"]')!==null`);
      await click('[data-testid="dialog-choice"]'); await opened(); await key('Escape'); await closed();
      assert.equal(await evaluate(`!!document.querySelector('[data-testid="select-dialog"]')`), true, 'Escape dismisses the menu before its dialog');
      await key('Escape'); await wait(`document.querySelector('[data-testid="select-dialog"]')===null`);
    });

    await t.test('menus fit both viewports, escape overflow clipping and retain selection in both languages', async () => {
      for (const locale of ['zh-CN', 'en']) for (const width of [314, 1360]) {
        await evaluate(`window.__locale(${JSON.stringify(locale)});window.scrollTo(0,0)`);
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await click(choice); await opened();
        const layout = await evaluate(`(()=>{const list=document.querySelector('[role="listbox"]'),r=list.getBoundingClientRect(),target=list.querySelector('[data-value="charlie"]'),o=target.getBoundingClientRect(),hit=document.elementFromPoint(o.x+15,o.y+o.height/2),trigger=document.querySelector('${choice}');return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:innerWidth,hit:target===hit||target.contains(hit),border:getComputedStyle(trigger).borderTopColor,selected:trigger.value,label:trigger.getAttribute('aria-label'),horizontal:document.documentElement.scrollWidth}})()`);
        assert.ok(layout.left >= 0 && layout.right <= width && layout.top >= 0 && layout.bottom <= 900, JSON.stringify(layout));
        assert.ok(layout.hit, 'A body portal remains clickable outside the clipped control container');
        assert.equal(layout.selected, 'charlie'); assert.equal(layout.label, locale === 'en' ? 'Choose item' : '选择项目');
        assert.equal(layout.border, 'rgb(116, 119, 117)'); assert.ok(layout.horizontal <= width);
        const screenshot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        await writeFile(path.join(runtime, `select-${locale}-${width}.png`), Buffer.from(screenshot.data, 'base64'));
        await evaluate(`document.querySelector('[role="listbox"]').scrollTop=200`); await pause(60);
        assert.equal(await evaluate(`!!document.querySelector('[role="listbox"]')`), true, 'Scrolling the list itself keeps it open');
        await evaluate('window.scrollTo(0,100)'); await closed(); await evaluate('window.scrollTo(0,0)');
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await click(choice); await opened(); await evaluate(`window.dispatchEvent(new Event('resize'))`); await closed();
        await click(choice); await opened(); await click('#outside'); await closed();
        assert.equal(await evaluate('document.activeElement.id'), 'outside');
      }
    });

    await t.test('real MP3 menu clicks submit the chosen bitrate and preserve it across language and format changes', async () => {
      await evaluate(`window.__view('downloader');window.__locale('zh-CN');window.scrollTo(0,0)`);
      await wait(`document.querySelector('input[type="url"]')!==null`);
      await evaluate(`[...document.querySelectorAll('button')].find(node=>node.textContent.trim()==='MP3').click()`);
      await click('[aria-label="MP3 比特率"]'); await opened(); await click('[role="option"][data-value="192"]'); await closed();
      assert.equal(await evaluate(`document.querySelector('[aria-label="MP3 比特率"]').textContent`), '192 kbps');
      await evaluate(`window.__locale('en')`); await wait(`document.querySelector('[aria-label="MP3 bitrate"]')?.value==='192'`);
      await click('input[type="url"]'); await page.send('Input.insertText', { text: 'https://media.example.invalid/chosen-bitrate' });
      await click('button[type="submit"]'); await wait(`document.querySelector('input[type="url"]').value===''`);
      assert.equal(requests.length, 1); assert.equal(requests[0].format_mode, 'mp3_192k');
      assert.equal(requests[0].url, 'https://media.example.invalid/chosen-bitrate');
      await evaluate(`[...document.querySelectorAll('button')].find(node=>node.textContent.trim()==='WAV').click()`);
      assert.equal(await evaluate(`document.querySelector('[aria-label="MP3 bitrate"]')===null`), true);
      await evaluate(`[...document.querySelectorAll('button')].find(node=>node.textContent.trim()==='MP3').click()`);
      assert.equal(await evaluate(`document.querySelector('[aria-label="MP3 bitrate"]').value`), '192');
    });
    assert.deepEqual(errors, []);
  } finally {
    page?.close(); if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
    if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
    await server.close();
    for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const resolved = await realpath(profile); assert.equal(path.dirname(resolved), runtime); assert.ok(path.basename(resolved).startsWith('select-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
