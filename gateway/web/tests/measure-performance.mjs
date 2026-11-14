import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { preview } from 'vite';

const project = await realpath(path.resolve(import.meta.dirname, '../../..'));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const label = process.argv[2] || 'current';
assert.match(label, /^[a-z0-9-]+$/);
const funnelIp = process.env.OPEN_SERVICE_FUNNEL_IP;
if (funnelIp) assert.ok(/^\d{1,3}(\.\d{1,3}){3}$/.test(funnelIp) && funnelIp.split('.').every((part) => Number(part) <= 255));
async function inside(...segments) {
  let current = project;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const metadata = await lstat(current);
      assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(current);
    }
    assert.equal(await realpath(current), current);
  }
  return current;
}
const runtime = await inside('target', 'frontend-performance');
const output = await inside('target', 'previews');
const reportFile = path.join(output, `performance-${label}.json`);
try { assert.ok((await lstat(reportFile)).isFile()); assert.equal(await realpath(reportFile), reportFile); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const profile = await mkdtemp(path.join(runtime, 'chrome-'));
const chrome = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert.ok(chrome, 'Chrome or Edge is required');
async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  let next = 0; const pending = new Map(); const listeners = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const entry = pending.get(message.id); pending.delete(message.id);
      if (message.error) entry?.reject(new Error(message.error.message)); else entry?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  return {
    send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    on(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    close() { socket.close(); },
  };
}
const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
let browser; let browserCdp;
const results = [];
try {
  browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-breakpad', '--disable-crash-reporter', '--disable-component-update', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', ...(funnelIp ? [`--host-resolver-rules=MAP mashiro.tail13585c.ts.net ${funnelIp}`] : []), `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let output = ''; const timer = setTimeout(() => reject(new Error('Chrome did not start')), 15000);
    browser.once('error', (error) => { clearTimeout(timer); reject(error); });
    browser.stderr.on('data', (chunk) => { output += chunk; const match = output.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  browserCdp = await connect(endpoint);
  const debugging = new URL(endpoint).origin.replace('ws:', 'http:');
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const scenarios = [
    { name: 'public-anonymous', url: 'https://mashiro.tail13585c.ts.net', mobile: true },
    { name: 'local-anonymous', url: origin, mock: true, mobile: true },
    { name: 'local-authenticated', url: origin, mock: true, authenticated: true },
    { name: 'local-delayed-font', url: origin, mock: true, authenticated: true, mobile: true, fontDelay: 5000 },
  ].filter((scenario) => !process.env.OPEN_SERVICE_SKIP_PUBLIC || scenario.mock);
  for (const scenario of scenarios) {
    console.log(`Measuring ${scenario.name}`);
    const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
    const targets = await (await fetch(`${debugging}/json/list`)).json();
    const page = await connect(targets.find((target) => target.id === targetId).webSocketDebuggerUrl);
    try {
      for (const domain of ['Page', 'Runtime', 'Network', 'Performance']) await page.send(`${domain}.enable`);
      await page.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await page.send('Emulation.setDeviceMetricsOverride', { width: scenario.mobile ? 390 : 1360, height: 844, deviceScaleFactor: 1, mobile: Boolean(scenario.mobile) });
      const failures = []; const requests = []; const responses = [];
      page.on('Network.loadingFailed', (event) => failures.push({ type: event.type, error: event.errorText }));
      page.on('Network.requestWillBeSent', (event) => requests.push({ url: event.request.url, type: event.type, timestamp: event.timestamp }));
      page.on('Network.responseReceived', ({ response }) => responses.push({ url: response.url, status: response.status, remoteIPAddress: response.remoteIPAddress, protocol: response.protocol }));
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
        window.__paint = { lcp: 0, cls: 0 };
        new PerformanceObserver(list => {for (const entry of list.getEntries()) window.__paint.lcp=entry.startTime;}).observe({type:'largest-contentful-paint',buffered:true});
        new PerformanceObserver(list => {for (const entry of list.getEntries()) if(!entry.hadRecentInput) window.__paint.cls+=entry.value;}).observe({type:'layout-shift',buffered:true});
        ${scenario.mock ? `window.WebSocket=class {static OPEN=1;readyState=1;send(){}close(){}addEventListener(){}removeEventListener(){}};` : ''}
      })();` });
      let failImageChunk = false;
      if (scenario.mock) {
        await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }, ...(scenario.fontDelay ? [{ urlPattern: 'https://fonts.googleapis.com/*' }] : []), ...(label.startsWith('after') ? [{ urlPattern: '*/assets/*Tools-*.js' }] : [])] });
        page.on('Fetch.requestPaused', async ({ requestId, request }) => {
          try {
            const url = new URL(request.url);
            if (url.hostname === 'fonts.googleapis.com') { await delay(scenario.fontDelay); await page.send('Fetch.continueRequest', { requestId }); return; }
            if (url.pathname.startsWith('/assets/')) {
              if (failImageChunk && /\/ImageTools-[^/]+\.js$/.test(url.pathname)) {
                failImageChunk = false;
                await page.send('Fetch.fulfillRequest', { requestId, responseCode: 503, responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }], body: Buffer.from('Temporary measurement failure').toString('base64') });
              } else await page.send('Fetch.continueRequest', { requestId });
              return;
            }
            const user = { id: 1, email: 'measure@example.invalid', storage_dir: 'measure', role: 'user', quota_gb: 50 };
            let status = 200; let data;
            if (url.pathname === '/api/auth/me') { data = scenario.authenticated ? user : { error: 'anonymous' }; if (!scenario.authenticated) status = 401; }
            else if (url.pathname === '/api/drive/files') data = { scope: 'personal', current_path: '', items: [{ name: 'measure.txt', rel_path: 'measure.txt', is_dir: false, size: 1, modified_at: 0 }], used_bytes: 1, quota_bytes: 50 * 1024 ** 3 };
            else if (url.pathname === '/api/drive/shares') data = [];
            else if (url.pathname === '/api/toolbox/apps') data = { convert: { available: false }, data: { available: false } };
            else if (url.pathname === '/api/monitor/snapshot') data = { timestamp: 0, services: [], active_tasks: [], system: { cpu_brand: 'Measure', cpu_cores: 1, cpu_usage_pct: 0, mem_used_bytes: 1, mem_total_bytes: 2, disk_used_bytes: 1, disk_total_bytes: 2, gpu: { available: false } } };
            else { status = 404; data = { error: 'Unmocked measurement endpoint' }; }
            await page.send('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(data)).toString('base64') });
          } catch {}
        });
      }
      const evaluate = async (expression) => {
        const value = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
        return value.result.value;
      };
      await page.send('Page.navigate', { url: scenario.url });
      const started = Date.now(); let ready = false;
      while (Date.now() - started < (scenario.mock ? 30000 : 90000)) {
        ready = await evaluate(`performance.getEntriesByName('first-contentful-paint').length>0 && ${scenario.authenticated ? `document.body.innerText.includes('measure.txt')` : `document.querySelector('input[type="email"]') !== null`}`);
        if (ready) break;
        await delay(100);
      }
      await delay(250);
      const report = await evaluate(`(() => {
        const navigation=performance.getEntriesByType('navigation')[0];
        return { url:location.origin, readyState:document.readyState, ttfb:navigation?.responseStart, domContentLoaded:navigation?.domContentLoadedEventEnd, load:navigation?.loadEventEnd,
          fcp:performance.getEntriesByName('first-contentful-paint')[0]?.startTime, ...window.__paint,
          overflow:document.documentElement.scrollWidth>innerWidth,
          resources:performance.getEntriesByType('resource').map(r=>({url:r.name,type:r.initiatorType,start:r.startTime,duration:r.duration,bytes:r.encodedBodySize,transfer:r.transferSize,blocking:r.renderBlockingStatus})),
          fonts:[...document.fonts].filter(f=>f.status==='loaded').map(f=>({family:f.family,weight:f.weight})) };
      })()`);
      const metrics = await page.send('Performance.getMetrics');
      const metric = Object.fromEntries(metrics.metrics.filter((item) => ['ScriptDuration', 'TaskDuration', 'LayoutDuration', 'RecalcStyleDuration', 'JSHeapUsedSize'].includes(item.name)).map((item) => [item.name, item.value]));
      const result = { scenario: scenario.name, ready, networkRoute: scenario.mock ? 'isolated-local-preview' : funnelIp ? `Funnel public IP ${funnelIp} with original TLS hostname` : 'system DNS (may use tailnet)', fontDelay: scenario.fontDelay || 0, cpuSlowdown: 4, ...report, metrics: metric, requests, responses, failures };
      results.push(result);
      await writeFile(reportFile, JSON.stringify(results, null, 2));
      console.log(JSON.stringify({ scenario: result.scenario, ready, ttfb: result.ttfb, fcp: result.fcp, lcp: result.lcp, cssBytes: result.resources.filter((r) => r.type === 'link' && r.url.includes('.css')).reduce((sum, r) => sum + r.bytes, 0), fontRequests: requests.filter((r) => r.type === 'Font').length, scriptMs: metric.ScriptDuration * 1000 }));
      if (label.startsWith('after') && scenario.mock) {
        assert.ok(ready, `${scenario.name} must become usable`);
        assert.deepEqual(requests.filter((request) => /^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(request.url)), [], 'Fonts must work without external requests');
        const featureChunk = /\/(?:WatchPartyView|ApplioView|DownloaderView|PublicShareView|ToolboxView|AudioTools|ImageTools|DocumentTools|DataTools)-[^/]+\.js$/;
        assert.ok(!requests.some((request) => featureChunk.test(new URL(request.url).pathname)), 'Initial login/drive must not request unused feature chunks');
        if (scenario.fontDelay) assert.ok(result.fcp < scenario.fontDelay, 'Delayed external font endpoint must not hold the first paint');
        if (scenario.name === 'local-authenticated') {
          const waitFor = async (expression) => {
            const deadline = Date.now() + 12000;
            while (Date.now() < deadline) {
              try { if (await evaluate(expression)) return; } catch {}
              await delay(80);
            }
            throw new Error(`Timed out: ${expression}`);
          };
          const click = (name) => evaluate(`(() => {const button=[...document.querySelectorAll('button')].find(node=>node.textContent.trim()===${JSON.stringify(name)});if(!button)throw new Error('Button missing');button.click();})()`);
          const chunkLoaded = (name) => requests.some((request) => new RegExp('/' + name + '-[^/]+\\.js$').test(new URL(request.url).pathname));
          await click('工具箱');
          await waitFor(`document.querySelector('#tab-convert')?.getAttribute('aria-selected') === 'true'`);
          assert.ok(chunkLoaded('ToolboxView') && !chunkLoaded('AudioTools') && !chunkLoaded('ImageTools'));
          await click('音频编辑');
          await waitFor(`document.querySelector('[aria-label="添加音频"]') !== null`);
          assert.ok(chunkLoaded('ToolboxView') && chunkLoaded('AudioTools'));
          assert.ok(!chunkLoaded('ImageTools') && !chunkLoaded('DocumentTools') && !chunkLoaded('DataTools'));
          failImageChunk = true;
          await click('图片处理');
          await waitFor(`document.body.innerText.includes('页面没能加载，请刷新重试。')`);
          const previousDocument = await evaluate('performance.timeOrigin');
          await click('刷新重试');
          await waitFor(`performance.timeOrigin !== ${previousDocument} && document.querySelector('#tab-convert') !== null`);
          await click('图片处理');
          await waitFor(`document.querySelector('#tool-image input[type=file]') !== null`);
          assert.ok(chunkLoaded('ImageTools'));
          await click('格式转换');
          await waitFor(`document.querySelector('#tool-convert [role=alert]') !== null`);
          await click('数据工具');
          await waitFor(`document.querySelector('#tool-data [role=alert]') !== null`);
          assert.ok(!chunkLoaded('DocumentTools') && !chunkLoaded('DataTools'), 'Legacy document and data code stays out of the portal');
          result.lazyLoading = { initialFeaturesDeferred: true, largeTabsLoadedOnVisit: true, legacyToolsExcluded: true, failedImportShowsRetry: true, reloadRetrySucceeded: true };
          console.log('On-demand toolbox chunks and failed-import retry verified');
        }
      }
    } finally {
      page.close(); await browserCdp.send('Target.closeTarget', { targetId });
    }
  }
  await writeFile(reportFile, JSON.stringify(results, null, 2));
} finally {
  if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
  if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), delay(5000)]); if (browser.exitCode === null) browser.kill(); }
  await new Promise((resolve) => server.httpServer.close(resolve));
  const resolved = await realpath(profile);
  assert.equal(path.dirname(resolved), runtime);
  await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
