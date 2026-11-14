import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const projectRoot = path.resolve(import.meta.dirname, '../../..');
const browserPath = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(existsSync);

async function directory(root, relative) {
  let current = root;
  for (const component of relative.split('/')) {
    assert.ok(component && !['.', '..'].includes(component));
    current = path.join(current, component);
    try { await mkdir(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const metadata = await lstat(current);
    assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink());
    assert.equal(path.relative(current, await realpath(current)), '', 'Directory cannot redirect');
  }
  return current;
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const callback = pending.get(message.id); pending.delete(message.id);
      if (message.error) callback?.reject(new Error(message.error.message));
      else callback?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => {
    for (const item of pending.values()) item.reject(new Error('Browser connection closed'));
    pending.clear();
  });
  return {
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
    },
    on(method, callback) { listeners.set(method, [...(listeners.get(method) || []), callback]); },
    close() { socket.close(); },
  };
}

function waveFile(duration) {
  const rate = 8000;
  const samples = Math.round(rate * duration);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF'); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVE', 8);
  buffer.write('fmt ', 12); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index++) {
    const envelope = 0.15 + 0.7 * Math.abs(Math.sin(index / rate * 1.8));
    buffer.writeInt16LE(Math.round(Math.sin(index / rate * Math.PI * 2 * 440) * envelope * 13000), 44 + index * 2);
  }
  return buffer;
}

function pdfFile() {
  const stream = 'BT /F1 24 Tf 48 330 Td (Toolbox PDF preview) Tj /F1 12 Tf 0 -40 Td (Generated local fixture - no personal data.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let content = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(content)); content += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(content);
  content += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(content);
}

export async function runToolboxBrowser({ onProgress } = {}) {
  assert.ok(browserPath, 'Chrome or Edge is required for real browser regression');
  assert.equal(path.relative(projectRoot, await realpath(projectRoot)), '', 'Project cannot redirect');
  const runtime = await directory(projectRoot, 'target/frontend-tests');
  const previews = await directory(projectRoot, 'target/previews');
  const profile = await mkdtemp(path.join(runtime, 'toolbox-'));
  const downloadsDir = await directory(profile, 'downloads');
  const previousEnvironment = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map((name) => [name, process.env[name]]));
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = profile;
  // No repository proxy is loaded: even a missed interception cannot reach the live API.
  // Keep the retired components covered while their replacement is verified separately.
  const legacyFixture = {
    name: 'legacy-toolbox-test-fixture',
    resolveId(id) { if (id === '/__legacy-tools.jsx') return '\0legacy-toolbox-fixture.jsx'; },
    load(id) {
      if (id !== '\0legacy-toolbox-fixture.jsx') return;
      return `import React,{useState} from 'react';import{createRoot}from'react-dom/client';
        import{DocumentTools}from'/src/components/toolbox/DocumentTools';import{DataTools}from'/src/components/toolbox/DataTools';import{LocaleProvider}from'/src/i18n/LocaleProvider';import{LanguageSwitch}from'/src/components/LanguageSwitch';import{displayMessage}from'/src/i18n';import'/src/index.css';
        const h=React.createElement;
        function Fixture(){const[active,setActive]=useState('documents');const[notice,setNotice]=useState('');const notify=(_,text)=>setNotice(text);
        return h('main',{className:'mx-auto max-w-6xl p-4'},h('div',{role:'tablist'},h('button',{onClick:()=>setActive('documents')},'文档'),h('button',{onClick:()=>setActive('data')},'数据工具')),
        h('section',{id:'tool-documents',hidden:active!=='documents'},h(DocumentTools,{notify})),h('section',{id:'tool-data',hidden:active!=='data'},h(DataTools,{notify})),h('p',{role:'status'},displayMessage(notice)))}
        createRoot(document.getElementById('root')).render(h(LocaleProvider,null,h(LanguageSwitch),h(Fixture)));`;
    },
    configureServer(vite) {
      vite.middlewares.use(async (request, response, next) => {
        if (request.url !== '/__legacy-tools.html') return next();
        response.setHeader('Content-Type', 'text/html');
        response.end(await vite.transformIndexHtml(request.url, '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__legacy-tools.jsx"></script></html>'));
      });
    },
  };
  const server = await createServer({ configFile: false, root: path.join(projectRoot, 'gateway/web'),
    plugins: [legacyFixture, react(), tailwindcss()], cacheDir: path.join(profile, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, open: false, hmr: false, watch: null },
  });
  let browser; let browserCdp; let page;
  const screenshots = []; const findings = []; const apiErrors = []; const externalErrors = []; const scriptErrors = [];
  const apiCalls = []; const mediaExports = []; const downloads = []; const downloadStates = new Map();
  const pdfRequests = [];
  let documentFails = false; let uploadSequence = 0;
  const uploads = new Map();
  const waves = new Map([['applio/audios/主唱片段.wav', 12], ['applio/audios/轻柔伴奏.wav', 16]]);
  const audioBuffers = new Map();
  const pdf = pdfFile();
  const fixtureAudio = waveFile(12);
  const notify = (message) => onProgress?.(message);
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
      '--disable-breakpad', '--disable-crash-reporter', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, `--crash-dumps-dir=${path.join(profile, 'crashes')}`,
      '--window-size=1360,1000', 'about:blank'],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
    const endpoint = await new Promise((resolve, reject) => {
      let output = ''; const timer = setTimeout(() => reject(new Error('Chrome debugging endpoint unavailable')), 15000);
      browser.once('error', (error) => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', (chunk) => { output += chunk.toString(); const match = output.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    browserCdp = await connect(endpoint);
    const debugOrigin = new URL(endpoint).origin.replace('ws:', 'http:');
    const targets = await (await fetch(debugOrigin + '/json/list')).json();
    page = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await browserCdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadsDir, eventsEnabled: true });
    browserCdp.on('Browser.downloadWillBegin', (event) => downloads.push(event));
    browserCdp.on('Browser.downloadProgress', (event) => downloadStates.set(event.guid, event.state));
    await page.send('Runtime.enable'); await page.send('Page.enable'); await page.send('Network.enable');
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "try { localStorage.setItem('open-service:locale', 'zh-CN'); } catch {}" });
    await page.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
    page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => scriptErrors.push(exceptionDetails.exception?.description || exceptionDetails.text));
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class {
        static OPEN=1;readyState=1;
        constructor(url,protocols){if(!String(url).includes('/api/'))return new NativeWebSocket(url,protocols);setTimeout(()=>this.onopen?.({}),0)}
        send(){}close(){this.readyState=3}addEventListener(){}removeEventListener(){}
      };
      window.__documentForms=[];const nativeSend=XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send=function(body){if(body instanceof FormData)window.__documentForms.push([...body.entries()].map(([name,value])=>[name,value instanceof File?{name:value.name,size:value.size,type:value.type}:value]));return nativeSend.call(this,body)};
      window.__gainNodes=[];const nativeGain=AudioContext.prototype.createGain;
      AudioContext.prototype.createGain=function(...args){const gain=nativeGain.apply(this,args);window.__gainNodes.push(gain);return gain};
    })();` });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    const user = { id: 42, email: 'toolbox@example.test', storage_dir: 'toolbox', role: 'user', quota_gb: 50 };
    const item = (rel) => ({ name: path.posix.basename(rel), rel_path: rel, is_dir: false, size: 192044, modified_at: 1794528000 });
    page.on('Fetch.requestPaused', async ({ requestId, request }) => {
      const url = new URL(request.url);
      if (url.origin === origin && ['/toolbox/convert/', '/toolbox/data/'].includes(url.pathname)) {
        await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: Buffer.from('<!doctype html><textarea aria-label="Isolated tool input"></textarea>').toString('base64') });
        return;
      }
      if (url.origin !== origin || !url.pathname.startsWith('/api/')) {
        const local = url.origin === origin || ['blob:', 'data:', 'about:', 'chrome-extension:'].includes(url.protocol);
        try {
          if (local) await page.send('Fetch.continueRequest', { requestId });
          else { externalErrors.push(request.url); await page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); }
        } catch (error) { if (!/Invalid InterceptionId|Browser connection closed/.test(error.message)) apiErrors.push(error.message); }
        return;
      }
      apiCalls.push([request.method, url.pathname]);
      if (url.pathname === '/api/drive/download' && url.searchParams.get('path')?.endsWith('.pdf')) pdfRequests.push({ method: request.method, url: request.url });
      let value = {}; let status = 200; let contentType = 'application/json'; let body;
      const responseHeaders = [];
      try {
        if (url.pathname === '/api/auth/me') value = user;
        else if (url.pathname === '/api/services' || url.pathname === '/api/drive/shares') value = [];
        else if (url.pathname === '/api/toolbox/apps') value = { convert: { available: true }, data: { available: true } };
        else if (url.pathname === '/api/monitor/snapshot') value = { timestamp: 1794528000, system: { cpu_brand: 'Isolated fixture', cpu_cores: 8, cpu_usage_pct: 5, mem_used_bytes: 1, mem_total_bytes: 32*1024**3, disk_used_bytes: 1, disk_total_bytes: 700*1024**3, gpu: { available: false, name: '', utilization_pct: 0, vram_used_mib: 0, vram_total_mib: 8192, temperature_c: 0, power_draw_w: 0 } }, services: [], active_tasks: [] };
        else if (url.pathname === '/api/drive/files') {
          const folder = url.searchParams.get('path') || '';
          value = { scope: 'personal', current_path: folder, used_bytes: 0, quota_bytes: 50*1024**3,
            items: folder === 'applio/audios' ? [...waves.keys()].filter((rel) => rel.startsWith(folder+'/')).map(item) : [] };
        } else if (url.pathname === '/api/toolbox/audio/preview') {
          const rel = url.searchParams.get('path'); assert.ok(waves.has(rel), 'Unknown audio fixture: '+rel);
          value = { duration: waves.get(rel), name: path.posix.basename(rel), peaks: Array.from({ length: 144 }, (_, i) => 0.1 + Math.abs(Math.sin(i*0.19) * Math.cos(i*0.035)) * 0.8) };
        } else if (url.pathname === '/api/drive/upload/init') {
          const input = JSON.parse(request.postData); assert.equal(input.target_dir, 'applio/audios');
          const id = `toolbox-${++uploadSequence}`; uploads.set(id, input);
          value = { upload_id: id, chunk_size: 8388608, total_chunks: 1, uploaded_chunks: [] };
        } else if (url.pathname.startsWith('/api/drive/upload/chunk/')) value = { ok: true };
        else if (url.pathname.startsWith('/api/drive/upload/complete/')) {
          const input = uploads.get(url.pathname.split('/').pop()); assert.ok(input);
          const filename = input.filename.replace(/\.wav$/, '(1).wav'); const rel = input.target_dir + '/' + filename;
          waves.set(rel, 12); value = { ok: true, filename, rel_path: rel };
        } else if (url.pathname === '/api/toolbox/media') {
          const payload = JSON.parse(request.postData); mediaExports.push(payload);
          const duration = payload.operation === 'trim_for_applio' ? Number(payload.end_time)-Number(payload.start_time) : 16;
          const rel = `applio/outputs/${payload.operation === 'mix_vocal_inst' ? '混音试听' : '裁剪片段'}.wav`;
          waves.set(rel, duration); value = { ok: true, output_rel_path: rel, message: '已保存到网盘' };
        } else if (url.pathname === '/api/toolbox/documents/capabilities') value = { ok: true, available: true, input_formats: ['docx','pdf','md'], output_formats: ['docx','pdf','md'], max_input_bytes: 32*1024**2, notice: '文字与基本结构，扫描 PDF 不提供 OCR。' };
        else if (url.pathname === '/api/toolbox/documents') {
          assert.equal(request.method, 'POST');
          if (documentFails) { documentFails = false; status = 400; value = { error: 'PDF 没有可提取文字，扫描件暂不支持 OCR（隔离测试）' }; }
          else value = { ok: true, filename: '交接说明_converted(1).pdf', output_rel_path: 'downloads/交接说明_converted(1).pdf', size: pdf.length, notice: '基本结构转换完成' };
        } else if (url.pathname === '/api/drive/download') {
          const rel = url.searchParams.get('path') || '';
          if (rel.endsWith('.pdf')) { body = pdf; contentType = url.searchParams.get('inline') === '1' ? 'application/pdf' : 'application/octet-stream'; }
          else {
            assert.ok(waves.has(rel), 'Unknown media request: '+rel);
            if (!audioBuffers.has(rel)) audioBuffers.set(rel, waveFile(waves.get(rel)));
            body = audioBuffers.get(rel); contentType = 'audio/wav';
          }
          const range = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'range')?.[1];
          if (range) {
            const match = /^bytes=(\d+)-(\d*)$/.exec(range);
            if (match) { const start=Number(match[1]); const end=match[2]?Math.min(Number(match[2]),body.length-1):body.length-1; responseHeaders.push({ name:'Content-Range',value:`bytes ${start}-${end}/${body.length}` }); body=body.subarray(start,end+1); status=206; }
          }
          responseHeaders.push({ name: 'Accept-Ranges', value: 'bytes' }, { name: 'Content-Length', value: String(body.length) });
          responseHeaders.push({ name: 'Content-Disposition', value: `${url.searchParams.get('inline') === '1' ? 'inline' : 'attachment'}; filename="fixture.${rel.endsWith('.pdf')?'pdf':'wav'}"; filename*=UTF-8''${encodeURIComponent(path.posix.basename(rel))}` });
        } else { status = 599; value = { error: `Unmocked API: ${request.method} ${url.pathname}` }; apiErrors.push(value.error); }
        await page.send('Fetch.fulfillRequest', { requestId, responseCode: status,
          responseHeaders: [{ name: 'Content-Type', value: contentType }, ...responseHeaders],
          body: (body || Buffer.from(JSON.stringify(value))).toString('base64') });
      } catch (error) {
        if (!/Invalid InterceptionId|Invalid state|No resource|Browser connection closed/.test(error.message)) {
          apiErrors.push(error.message);
          await page.send('Fetch.fulfillRequest', { requestId, responseCode: 599, body: Buffer.from(JSON.stringify({ error: error.message })).toString('base64') }).catch(() => {});
        }
      }
    });

    const evaluate = async (expression) => {
      const value = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
      return value.result.value;
    };
    const waitFor = async (expression, timeout = 12000) => {
      const deadline = Date.now()+timeout;
      while (Date.now()<deadline) { if (await evaluate(expression)) return; await pause(70); }
      throw new Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`);
    };
    const click = (text, scope = '') => evaluate(`(() => { const node=[...document.querySelectorAll(${JSON.stringify(scope+' button')})].find(node=>node.textContent.trim()===${JSON.stringify(text)});if(!node)throw Error('Button missing: '+${JSON.stringify(text)});node.click()})()`);
    const setValue = (selector, value) => evaluate(`(() => {const element=document.querySelector(${JSON.stringify(selector)});if(!element)throw Error('Input missing');const proto=element.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:element.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(element,${JSON.stringify(String(value))});element.dispatchEvent(new Event('input',{bubbles:true}));element.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    const tab = async (name) => {
      await waitFor(`[...document.querySelectorAll('[role="tablist"] button')].some(node=>node.textContent.trim()===${JSON.stringify(name)})`);
      await click(name, '[role="tablist"]');
      const selector = { '音频编辑': '#tool-audio [aria-label="选择音频"]', '图片处理': '#tool-image input[type=file]', '文档': '#tool-documents input[type=file]', '数据工具': '#tool-data [aria-label="数据工具输入"]' }[name];
      await waitFor(`document.querySelector(${JSON.stringify(selector)}) !== null`);
    };
    const screenshotsFor = async (kind) => {
      const capture = !process.env.TOOLBOX_SCREENSHOTS || process.env.TOOLBOX_SCREENSHOTS.split(',').includes(kind);
      await waitFor(`document.querySelector('.fixed.bottom-6.right-6')===null`,6500);
      for (const [label,width,height] of [['desktop',1360,1000],['mobile',390,844]]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width,height,deviceScaleFactor:1,mobile:label==='mobile' });
        await evaluate(`document.scrollingElement.scrollTo(0,0);document.querySelector('main')?.scrollTo(0,0)`);
        await pause(180);
        const fullHeight=await evaluate(`Math.min(2400,Math.max(${height},(document.querySelector('main')?.scrollHeight||0)+64))`);
        if(fullHeight>height){await page.send('Emulation.setDeviceMetricsOverride',{width,height:fullHeight,deviceScaleFactor:1,mobile:label==='mobile'});await pause(100)}
        await evaluate(`Promise.race([document.fonts.ready,new Promise(resolve=>setTimeout(resolve,4000))])`);
        const metrics=await evaluate(`({width:document.documentElement.scrollWidth,height:Math.max(document.documentElement.scrollHeight,document.body.scrollHeight)})`);
        if(metrics.width>width+1)findings.push({id:'overflow-'+kind+'-'+label,message:`${kind}/${label} horizontal overflow: ${metrics.width}>${width}`});
        if(kind==='documents'&&label==='mobile'){
          const title=await evaluate(`(() => {const heading=[...document.querySelectorAll('#tool-documents h3')].find(node=>node.textContent.includes('_converted'));const bounds=heading.getBoundingClientRect();return {width:bounds.width,height:bounds.height}})()`);
          if(title.width<180||title.height>64)findings.push({id:'document-result-mobile-width',message:'Mobile result title is squeezed into vertical text: '+JSON.stringify(title)});
        }
        if (capture) {
          const screenshot=await page.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height:Math.min(metrics.height,2400),scale:1}});
          const filename=path.join(previews,`toolbox-${kind}-${label}.png`);
          try{const metadata=await lstat(filename);assert.ok(metadata.isFile()&&!metadata.isSymbolicLink());assert.equal(path.relative(filename,await realpath(filename)),'')}catch(error){if(error.code!=='ENOENT')throw error}
          await writeFile(filename,Buffer.from(screenshot.data,'base64'));screenshots.push(filename);
        }
      }
      await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:1000,deviceScaleFactor:1,mobile:false});
      await pause(100);
    };
    const finishDownload = async (before, extension) => {
      const deadline=Date.now()+15000;
      while(Date.now()<deadline){const download=downloads.slice(before).find(item=>item.suggestedFilename.endsWith(extension));if(download&&downloadStates.get(download.guid)==='completed'){const filename=path.join(downloadsDir,download.suggestedFilename);assert.equal(path.dirname(filename),downloadsDir);return {download,bytes:await readFile(filename)}}await pause(70)}
      throw new Error('Browser download did not complete: '+extension+' '+JSON.stringify({
        downloads:downloads.slice(before).map(item=>({filename:item.suggestedFilename,state:downloadStates.get(item.guid),url:item.url})),
        files:await readdir(downloadsDir),pdfRequests,apiErrors,
      }));
    };

    await page.send('Page.navigate',{url:origin});
    await waitFor(`document.body?.innerText.includes('我的网盘')`);
    await click('工具箱','#service-navigation');
    await tab('音频编辑');
    await waitFor(`document.querySelector('#tool-audio [aria-label="选择音频"]')?.value`);
    await waitFor(`document.querySelector('#tool-audio [aria-label="音频波形"] path')?.getAttribute('d')?.length>100`);
    await evaluate(`Promise.race([Promise.all([document.fonts.load('400 16px "Noto Sans SC"','音频图片文档工具箱中文'),document.fonts.load('500 16px "Google Sans"','Open-Service'),document.fonts.load('500 16px "Google Sans Code"','123456')]),new Promise(resolve=>setTimeout(resolve,12000))])`);
    assert.equal(await evaluate(`document.fonts.check('400 16px "Noto Sans SC"','音频')`),true);

    // A real local WAV is uploaded through the application's normal chunk API.
    await evaluate(`(() => {const bytes=Uint8Array.from(atob(${JSON.stringify(fixtureAudio.toString('base64'))}),c=>c.charCodeAt(0));const transfer=new DataTransfer();transfer.items.add(new File([bytes],'录音示例.wav',{type:'audio/wav'}));const input=document.querySelector('#tool-audio input[type=file]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await waitFor(`document.querySelector('#tool-audio [aria-label="选择音频"]')?.value.includes('录音示例(1).wav')`);
    await waitFor(`Number(document.querySelector('[aria-label="裁剪终点秒数"]').value)===12`);
    await waitFor(`document.querySelector('#tool-audio audio').readyState>=1`);
    await pause(120);
    for (const [side,ratio] of [['start',0.25],['end',0.75]]) {
      await evaluate(`document.querySelector('#tool-audio [aria-label="音频波形"]').scrollIntoView({block:'center'})`);
      const bounds=await evaluate(`(() => {const svg=document.querySelector('#tool-audio [aria-label="音频波形"]');const box=svg.parentElement.getBoundingClientRect();const handle=document.querySelector('#tool-audio [data-handle=${side}]').getBoundingClientRect();return {x:Math.max(box.left+2,Math.min(box.right-2,handle.left+handle.width/2)),y:box.top+box.height/2,target:box.left+box.width*${ratio}}})()`);
      await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:bounds.x,y:bounds.y});
      await page.send('Input.dispatchMouseEvent',{type:'mousePressed',x:bounds.x,y:bounds.y,button:'left',buttons:1,clickCount:1});
      await pause(60);
      for(let step=1;step<=6;step++){
        await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:bounds.x+(bounds.target-bounds.x)*step/6,y:bounds.y,button:'left',buttons:1});
        await pause(30);
      }
      await page.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:bounds.target,y:bounds.y,button:'left',buttons:0,clickCount:1});
    }
    const range=await evaluate(`[Number(document.querySelector('[aria-label="裁剪起点秒数"]').value),Number(document.querySelector('[aria-label="裁剪终点秒数"]').value)]`);
    assert.ok(range[0]>2&&range[0]<4&&range[1]>8&&range[1]<10,JSON.stringify(range));
    await evaluate(`void (window.__audioChoice = document.querySelector('#tool-audio select'))`);
    await click('English');
    await waitFor(`document.querySelector('#tool-audio [aria-label="Choose audio"]') !== null`);
    assert.equal(await evaluate(`document.querySelector('#tool-audio select') === window.__audioChoice && window.__audioChoice.value.includes('录音示例(1).wav')`), true);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('#tool-audio input[type=number]')].map(input => Number(input.value))`), range);
    await click('中文');
    await evaluate(`document.querySelector('#tool-audio [aria-label="试听"]').click()`);
    await waitFor(`document.querySelector('#tool-audio [aria-label="暂停试听"]') && !document.querySelector('#tool-audio audio').paused`);
    await pause(150);
    assert.ok(await evaluate(`document.querySelector('#tool-audio audio').currentTime>=${range[0]-0.1}`));
    await evaluate(`document.querySelector('#tool-audio [aria-label="暂停试听"]').click()`);
    await click('导出片段','#tool-audio');
    await waitFor(`document.querySelector('#tool-audio a[download]')!==null`);
    assert.equal(mediaExports[0].operation,'trim_for_applio');
    assert.ok(Math.abs(Number(mediaExports[0].start_time)-range[0])<0.03);
    assert.ok(Math.abs(Number(mediaExports[0].end_time)-range[1])<0.03);
    await screenshotsFor('audio'); notify('Audio upload, real pointer trim, preview and export passed');

    await click('混音','#tool-audio');
    await waitFor(`document.querySelectorAll('#tool-audio [aria-label="音频波形"]').length===2`);
    await setValue('#tool-audio [aria-label="人声音量"]','1.4'); await setValue('#tool-audio [aria-label="伴奏音量"]','0.55');
    await evaluate(`document.querySelector('#tool-audio [aria-label="试听混音"]').click()`);
    await waitFor(`!document.querySelectorAll('#tool-audio audio')[0].paused && !document.querySelectorAll('#tool-audio audio')[1].paused`);
    const gains=await evaluate(`window.__gainNodes.slice(0,2).map(node=>node.gain.value)`);
    assert.ok(Math.abs(gains[0]-0.7)<0.001&&Math.abs(gains[1]-0.275)<0.001,JSON.stringify(gains));
    await setValue('#tool-audio [aria-label="选择伴奏"]','applio/audios/主唱片段.wav');
    await waitFor(`[...document.querySelectorAll('#tool-audio audio')].slice(0,2).every(audio=>audio.paused&&audio.currentTime===0)`);
    await setValue('#tool-audio [aria-label="选择伴奏"]','applio/audios/轻柔伴奏.wav');
    await waitFor(`document.querySelectorAll('#tool-audio audio')[1].readyState>=1`);
    // A rejected second-track play must not leave the first track playing alone.
    await evaluate(`(() => {window.__originalPlay=HTMLMediaElement.prototype.play;let once=true;HTMLMediaElement.prototype.play=function(...args){if(once&&this===document.querySelectorAll('#tool-audio audio')[1]){once=false;return Promise.reject(new Error('模拟伴奏播放失败'))}return window.__originalPlay.apply(this,args)}})()`);
    await evaluate(`document.querySelector('#tool-audio [aria-label="试听混音"]').click()`);
    await waitFor(`document.body.innerText.includes('模拟伴奏播放失败')&&[...document.querySelectorAll('#tool-audio audio')].slice(0,2).every(audio=>audio.paused)`);
    await evaluate(`HTMLMediaElement.prototype.play=window.__originalPlay;delete window.__originalPlay`);
    await evaluate(`document.querySelector('#tool-audio [aria-label="试听混音"]').click()`);
    await waitFor(`[...document.querySelectorAll('#tool-audio audio')].slice(0,2).every(audio=>!audio.paused)`);
    await click('导出混音','#tool-audio');
    await waitFor(`document.querySelector('#tool-audio a[download]')?.href.includes('mix') || document.querySelector('#tool-audio a[download]')?.href.includes(encodeURIComponent('混音试听'))`);
    assert.equal(mediaExports.at(-1).vocal_volume,1.4); assert.equal(mediaExports.at(-1).inst_volume,0.55);
    await screenshotsFor('mix');
    await evaluate(`document.querySelector('#tool-audio audio[controls]').play()`);
    await waitFor(`!document.querySelector('#tool-audio audio[controls]').paused`);
    assert.equal(await evaluate(`[...document.querySelectorAll('#tool-audio audio')].slice(0,2).every(audio=>audio.paused)`),true);
    await click('转格式','#tool-audio');
    await waitFor(`[...document.querySelectorAll('#tool-audio audio')].every(audio=>audio.paused)`);
    await evaluate(`document.querySelector('#tool-audio audio[controls]').play()`);
    await waitFor(`!document.querySelector('#tool-audio audio[controls]').paused`);
    await tab('图片处理');
    const activeAudio=await evaluate(`[...document.querySelectorAll('#tool-audio audio')].map(audio=>({controls:audio.controls,paused:audio.paused}))`);
    if(activeAudio.some(audio=>!audio.paused)){
      const finding={id:'audio-result-keeps-playing',message:'Switching tool tabs does not stop exported-result audio: '+JSON.stringify(activeAudio)};
      findings.push(finding);notify('FINDING '+finding.message);
      await evaluate(`[...document.querySelectorAll('audio')].forEach(audio=>audio.pause())`);
    }
    notify('Mix gain/export and tab playback isolation checked');

    await evaluate(`(async () => {const canvas=document.createElement('canvas');canvas.width=1600;canvas.height=1000;const context=canvas.getContext('2d');const gradient=context.createLinearGradient(0,0,1600,1000);gradient.addColorStop(0,'#0b57d0');gradient.addColorStop(.55,'#78a8f7');gradient.addColorStop(1,'#188038');context.fillStyle=gradient;context.fillRect(0,0,1600,1000);for(let i=0;i<18;i++){context.fillStyle='rgba(255,255,255,'+(0.04+i*.006)+')';context.beginPath();context.arc(120+i*85,700-Math.sin(i)*190,160,0,Math.PI*2);context.fill()}context.fillStyle='white';context.font='500 88px "Google Sans"';context.fillText('OPEN SERVICE',110,220);context.font='400 42px "Noto Sans SC"';context.fillText('本地图片处理 · 生成的测试素材',110,300);const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));const transfer=new DataTransfer();transfer.items.add(new File([blob],'toolbox-image.png',{type:'image/png'}));const input=document.querySelector('#tool-image input[type=file]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await waitFor(`document.querySelector('#tool-image img[alt="处理后"]')!==null`);
    await click('PNG无损，保留透明背景','#tool-image');
    assert.equal(await evaluate(`document.querySelector('#tool-image [aria-label="图片画质"]')===null`),true);
    await setValue('#tool-image [aria-label="图片输出宽度"]','800');
    await waitFor(`document.querySelector('#tool-image').innerText.includes('800 × 500') && document.querySelector('#tool-image a[download]')?.getAttribute('aria-disabled')==='false'`);
    await setValue('#tool-image [aria-label="拖动对比处理前后的图片"]','72');
    await evaluate(`void (window.__imageBeforeLocale = document.querySelector('#tool-image img'))`);
    const imageSourceBeforeLocale = await evaluate(`window.__imageBeforeLocale.src`);
    await click('English');
    await waitFor(`document.querySelector('#tool-image [aria-label="Output image width"]')?.value === '800'`);
    assert.equal(await evaluate(`document.querySelector('#tool-image img') === window.__imageBeforeLocale && document.querySelector('#tool-image h3').textContent === 'toolbox-image.png'`), true);
    assert.equal(await evaluate(`document.querySelector('#tool-image img').src`), imageSourceBeforeLocale);
    await click('中文');
    assert.ok(await evaluate(`document.querySelector('#tool-image img[alt="处理后"]').parentElement.style.clipPath.includes('72%')`));
    const imageBefore=downloads.length;await evaluate(`document.querySelector('#tool-image a[download]').click()`);
    const imageDownload=await finishDownload(imageBefore,'.png');
    assert.equal(imageDownload.bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(imageDownload.bytes.readUInt32BE(16),800);assert.equal(imageDownload.bytes.readUInt32BE(20),500);
    assert.ok(await evaluate(`/比原图[小大] \\d+%/.test(document.querySelector('#tool-image').innerText)`));
    await click('100% 查看','#tool-image');
    const zoom=await evaluate(`(() => {const inner=document.querySelector('#tool-image img[alt="处理前"]').parentElement;const frame=inner.parentElement;const slider=document.querySelector('#tool-image [aria-label="拖动对比处理前后的图片"]');frame.scrollLeft=350;frame.scrollTop=150;return {width:inner.getBoundingClientRect().width,height:inner.getBoundingClientRect().height,scroll:frame.scrollLeft,sliderInside:inner.contains(slider)}})()`);
    assert.equal(zoom.width,1600);assert.equal(zoom.height,1000);assert.ok(zoom.scroll>0);assert.equal(zoom.sliderInside,false);
    await click('适应窗口','#tool-image');
    await screenshotsFor('image');notify('Image local PNG, comparison, no PNG quality, resize and actual Blob download passed');

    await page.send('Page.navigate', { url: origin + '/__legacy-tools.html' });
    await waitFor(`document.querySelector('#tool-documents input[type=file]') !== null`);
    await tab('文档'); await waitFor(`document.querySelector('#tool-documents').innerText.includes('选择要转换的文档')`);
    await evaluate(`(() => {const transfer=new DataTransfer();transfer.items.add(new File(['# 项目交接\\n\\n生成的文档测试内容。'],'交接说明.md',{type:'text/markdown'}));const input=document.querySelector('#tool-documents input[type=file]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await waitFor(`!([...document.querySelectorAll('#tool-documents button')].find(button=>button.textContent.trim()==='转换文档')?.disabled)`);
    await click('转换文档','#tool-documents');await waitFor(`document.querySelector('#tool-documents').innerText.includes('交接说明_converted(1).pdf')`);
    const submitted=await evaluate(`window.__documentForms.at(-1)`);
    assert.equal(submitted.find(([name])=>name==='file')[1].name,'交接说明.md');assert.equal(submitted.find(([name])=>name==='target_format')[1],'pdf');
    await click('预览','#tool-documents');await waitFor(`document.querySelector('#tool-documents iframe[title="转换后的 PDF"]')!==null`);
    assert.ok(await evaluate(`document.querySelector('#tool-documents iframe').src.includes('inline=1')`));
    const docBefore=downloads.length;await evaluate(`document.querySelector('#tool-documents a[download]').click()`);
    const documentDownload=await finishDownload(docBefore,'.pdf');assert.ok(documentDownload.bytes.subarray(0,5).toString()==='%PDF-');
    assert.equal(documentDownload.download.suggestedFilename,'交接说明_converted(1).pdf');
    await screenshotsFor('documents');
    documentFails=true;await click('转换文档','#tool-documents');
    await waitFor(`document.body.innerText.includes('扫描件暂不支持 OCR（隔离测试）')`);
    notify('Document real FormData/XHR, renamed output download/PDF preview and error display passed');

    await tab('数据工具');
    await setValue('#tool-data [aria-label="数据工具输入"]','{"项目":"中文工具箱","count":2}');
    await waitFor(`document.querySelector('#tool-data [aria-label="数据工具结果"]').value.includes('中文工具箱')`);
    await evaluate(`void (window.__jsonInput = document.querySelector('#tool-data textarea'))`);
    await click('English');
    await waitFor(`document.querySelector('#tool-data [aria-label="Data tool input"]') !== null`);
    assert.equal(await evaluate(`document.querySelector('#tool-data textarea') === window.__jsonInput && window.__jsonInput.value === '{"项目":"中文工具箱","count":2}'`), true);
    await click('中文');
    assert.equal(await evaluate(`document.querySelector('#tool-data [aria-label="时间戳"]')===null`),true);
    await click('压缩','#tool-data');assert.equal(await evaluate(`document.querySelector('#tool-data [aria-label="数据工具结果"]').value`),'{"项目":"中文工具箱","count":2}');
    await setValue('#tool-data [aria-label="数据工具输入"]','{"项目":');
    await waitFor(`document.querySelector('#tool-data [role="status"]')?.textContent && document.querySelector('#tool-data [aria-label="数据工具结果"]').value===''`);
    await click('Base64','#tool-data nav');
    const chinese='你好，工具箱 👋';await setValue('#tool-data [aria-label="数据工具输入"]',chinese);
    const encoded=Buffer.from(chinese).toString('base64');
    await waitFor(`document.querySelector('#tool-data [aria-label="数据工具结果"]').value===${JSON.stringify(encoded)}`);
    await click('解码','#tool-data');await setValue('#tool-data [aria-label="数据工具输入"]',encoded);
    await waitFor(`document.querySelector('#tool-data [aria-label="数据工具结果"]').value===${JSON.stringify(chinese)}`);
    await screenshotsFor('data');
    await click('时间戳','#tool-data nav');await setValue('#tool-data [aria-label="时间戳"]','1700000000');
    await waitFor(`document.querySelector('#tool-data [aria-label="日期和时间"]').value==='2023-11-15T06:13:20'`);
    await setValue('#tool-data [aria-label="日期和时间"]','2026-11-13T12:34:56');
    const expectedStamp=String(Date.parse('2026-11-13T12:34:56+08:00')/1000);
    await waitFor(`document.querySelector('#tool-data [aria-label="时间戳"]').value===${JSON.stringify(expectedStamp)}`);
    await setValue('#tool-data [aria-label="时间戳单位"]','milliseconds');
    await waitFor(`document.querySelector('#tool-data [aria-label="时间戳"]').value===${JSON.stringify(String(Number(expectedStamp)*1000))}`);
    assert.equal(await evaluate(`document.querySelector('#tool-data [aria-label="数据工具输入"]')===null`),true);
    await screenshotsFor('timestamp');
    await click('文件校验','#tool-data nav');
    const content='工具箱校验测试\nabc123';const expectedHash=createHash('sha256').update(content).digest('hex');
    await evaluate(`(() => {const transfer=new DataTransfer();transfer.items.add(new File([${JSON.stringify(content)}],'hash-fixture.txt',{type:'text/plain'}));const input=document.querySelector('#tool-data input[type=file]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await waitFor(`document.querySelector('#tool-data').innerText.includes(${JSON.stringify(expectedHash)})`);
    await setValue('#tool-data input[placeholder="64 位 SHA-256，可留空"]',expectedHash.toUpperCase());
    await waitFor(`document.querySelector('#tool-data').innerText.includes('校验一致，文件内容相同')`);
    await setValue('#tool-data input[placeholder="64 位 SHA-256，可留空"]',(expectedHash[0]==='0'?'1':'0')+expectedHash.slice(1));
    await waitFor(`document.querySelector('#tool-data').innerText.includes('校验值不同')`);
    notify('Data JSON, UTF-8 Base64, timestamp round trip/units, integrated layout and real local hash passed');
    await click('密码 / UUID','#tool-data nav');
    const password = () => evaluate(`document.querySelector('#tool-data [aria-label="复制密码"]').previousElementSibling.textContent`);
    const originalIdentifier = await evaluate(`document.querySelector('#tool-data [aria-label="复制UUID"]').previousElementSibling.textContent`);
    assert.equal((await password()).length,16);
    await setValue('#tool-data [aria-label="密码长度"]','6');
    await waitFor(`document.querySelector('#tool-data').innerText.includes('6 位')`);
    assert.equal((await password()).length,6,'Displayed password must immediately match its length setting');
    await evaluate(`document.querySelector('#tool-data input[type=checkbox]').click()`);
    assert.match(await password(),/^[a-zA-Z0-9]{6}$/,'Disabling symbols must update the displayed password');
    await setValue('#tool-data [aria-label="密码长度"]','24');
    await waitFor(`document.querySelector('#tool-data').innerText.includes('24 位')`);
    assert.match(await password(),/^[a-zA-Z0-9]{24}$/);
    await click('重新生成','#tool-data');
    assert.match(await password(),/^[a-zA-Z0-9]{24}$/,'Manual generation must keep the current settings');
    await evaluate(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.__copiedPassword=value;}}})`);
    await evaluate(`document.querySelector('#tool-data [aria-label="复制密码"]').click()`);
    assert.equal(await evaluate('window.__copiedPassword'),await password(),'Copy must use the displayed password');
    assert.equal(await evaluate(`document.querySelector('#tool-data [aria-label="复制UUID"]').previousElementSibling.textContent`),originalIdentifier,'Password settings must not regenerate UUID');
    notify('Password settings, current-value copy and independent UUID checked');

    assert.deepEqual(apiErrors,[],'Every API must be mocked');assert.deepEqual(externalErrors,[],'Unexpected external page request');
    assert.deepEqual(scriptErrors,[],'Browser runtime error');
    const summary={screenshots,findings,api_calls:apiCalls.length,downloads:downloads.map(item=>item.suggestedFilename)};
    const report=path.join(previews,'toolbox-browser-results.json');
    try{const metadata=await lstat(report);assert.ok(metadata.isFile()&&!metadata.isSymbolicLink());assert.equal(path.relative(report,await realpath(report)),'')}catch(error){if(error.code!=='ENOENT')throw error}
    await writeFile(report,JSON.stringify(summary,null,2));
    assert.deepEqual(findings,[],'Toolbox user-visible regressions');
    return summary;
  } finally {
    page?.close();
    if(browserCdp){await browserCdp.send('Browser.close').catch(()=>{});browserCdp.close()}
    if(browser&&browser.exitCode===null){await Promise.race([once(browser,'exit'),pause(5000)]);if(browser.exitCode===null)browser.kill()}
    await server.close();
    const resolved=await realpath(profile);
    if(path.dirname(resolved)===runtime&&path.basename(resolved).startsWith('toolbox-'))await rm(resolved,{recursive:true,force:true,maxRetries:10,retryDelay:200});
    for(const [name,value]of Object.entries(previousEnvironment)){if(value===undefined)delete process.env[name];else process.env[name]=value}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  test('real Chrome toolbox regression and desktop/mobile screenshots', { timeout: 180000 }, (t) => runToolboxBrowser({ onProgress: (message) => t.diagnostic(message) }));
}
