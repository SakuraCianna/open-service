import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHmac, verify, generateKeyPairSync } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const upstream = process.env.IT_TOOLS_URL || 'http://open-service-it-tools:8080';
const prefix = '/toolbox/data/';
const reportDir = process.env.REPORT_DIR || '/reports';
const results = [];
const compression = {};
const navigation = [];
let hangConfig = true;
const proxy = createServer((req, res) => {
  if (req.url === '/__navigation-host') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Embedded tools</title></head><body style="margin:0"><iframe id="navigation-frame" title="Data tools" src="${prefix}" style="display:block;width:100%;height:100vh;border:0"></iframe></body></html>`);
    return;
  }
  if (hangConfig && /\/(tools-filter|tools-settings|external-tools)\.json$/.test(req.url)) return;
  const forwarded = request(new URL(req.url, upstream), { method: req.method, headers: { ...req.headers, host: new URL(upstream).host } }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  forwarded.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(forwarded);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const origin = `http://127.0.0.1:${proxy.address().port}`;
const profile = await mkdtemp(join(tmpdir(), 'it-tools-chromium-'));
const browser = spawn(process.env.CHROME_PATH || '/usr/bin/chromium', ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
const browserEndpoint = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Chromium startup timed out')), 15000);
  browser.stderr.on('data', chunk => {
    stderr += chunk.toString();
    const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (match) { clearTimeout(timer); resolve(match[1]); }
  });
  browser.once('exit', code => reject(new Error(`Chromium exited ${code}`)));
});
const debuggerOrigin = browserEndpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '');
const target = await (await fetch(`${debuggerOrigin}/json/new?about:blank`, { method: 'PUT' })).json();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await once(socket, 'open');
let messageId = 0;
const pending = new Map();
const requests = [];
const blockedRequests = [];
const exceptions = [];
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.id) {
    const promise = pending.get(message.id);
    if (!promise) return;
    pending.delete(message.id);
    message.error ? promise.reject(new Error(JSON.stringify(message.error))) : promise.resolve(message.result);
  }
  if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url);
  if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
  if (message.method === 'Fetch.requestPaused') {
    const { requestId, request: { url } } = message.params;
    const continuation = url.startsWith(origin) || /^(data|blob):/.test(url)
      ? send('Fetch.continueRequest', { requestId })
      : (blockedRequests.push(url), send('Fetch.failRequest', { requestId, errorReason: 'InternetDisconnected' }));
    continuation.catch(error => {
      // A navigation can cancel an intercepted preload before CDP continues it.
      if (!error.message.includes('Invalid InterceptionId')) exceptions.push(error.message);
    });
  }
});
function send(method, params = {}) {
  const id = ++messageId;
  const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  socket.send(JSON.stringify({ id, method, params }));
  return promise;
}
async function evaluate(expression) {
  const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
  return response.result.value;
}
async function waitFor(expression, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await evaluate(expression)) return; } catch { /* Navigation replaces the execution context. */ }
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`);
}
async function navigate(path, selector = '.portal-tools') {
  await send('Page.navigate', { url: `${origin}${prefix}${path}` });
  await waitFor(`location.pathname === ${JSON.stringify(prefix + path)} && !!document.querySelector(${JSON.stringify(selector)})`);
}
async function input(selector, value) {
  await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`);
  await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
}
async function click(selector) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}
async function check(name, action) {
  const start = Date.now();
  await action();
  results.push({ name, passed: true, durationMs: Date.now() - start });
  console.log(`PASS ${name}`);
}
async function rawResponse(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}
async function noStoredContent(sentinels) {
  const persisted = await evaluate(`JSON.stringify({ local: {...localStorage}, session: {...sessionStorage}, state: history.state, url: location.href })`);
  for (const value of sentinels) assert.ok(!persisted.includes(value), `Sensitive value persisted: ${value.slice(0, 10)}`);
}
const tokenSelector = '[data-test-id="jwt-generated-token"] [data-test-id="area-content"]';
const jsonInput = '[data-test-id="json-input"]';
const tokenInput = '[data-test-id="jwt-token"]';
const verificationKey = '[data-test-id="jwt-verification-key"]';
await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable'].map(method => send(method)));
await send('Page.addScriptToEvaluateOnNewDocument', { source: `try {if(!localStorage.getItem('open-service:locale')){localStorage.setItem('open-service:locale','zh-CN');document.cookie='os_locale=zh-CN; Path=/';}}catch{}` });
await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 950, deviceScaleFactor: 1, mobile: false });
try {
  await mkdir(reportDir, { recursive: true });
  await check('prefix redirect, deep link, missing resources, no cross-origin isolation', async () => {
    const redirect = await fetch(`${upstream}/toolbox/data`, { redirect: 'manual' });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get('location'), prefix);
    const deep = await fetch(`${upstream}${prefix}json-prettify`);
    assert.equal(deep.status, 200);
    assert.ok((await deep.text()).includes(`<base href="${prefix}">`));
    assert.equal(deep.headers.get('cross-origin-embedder-policy'), null);
    assert.equal(deep.headers.get('cross-origin-opener-policy'), null);
    for (const path of ['missing.js', 'assets/missing.js', 'fonts/missing.woff2']) assert.equal((await fetch(`${upstream}${prefix}${path}`)).status, 404);
  });
  await check('immutable assets, gzip byte equivalence, Vary and uncompressed Range', async () => {
    const html = await rawResponse(`${upstream}${prefix}`);
    assert.equal(html.headers['cache-control'], 'no-cache');
    const path = html.body.toString().match(/<script[^>]+src="([^"]+\.js)"/)[1];
    const url = new URL(path, `${upstream}${prefix}`);
    const plain = await rawResponse(url);
    const compressed = await rawResponse(url, { 'Accept-Encoding': 'gzip' });
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.ok(compressed.headers.vary.toLowerCase().includes('accept-encoding'));
    assert.ok(compressed.headers['cache-control'].includes('immutable'));
    assert.deepEqual(gunzipSync(compressed.body), plain.body);
    Object.assign(compression, { identityBytes: plain.body.length, gzipBytes: compressed.body.length });
    const range = await rawResponse(url, { 'Accept-Encoding': 'gzip', Range: 'bytes=0-63' });
    assert.equal(range.status, 206);
    assert.equal(range.headers['content-encoding'], undefined);
    assert.deepEqual(range.body, plain.body.subarray(0, 64));
    const fontCss = await rawResponse(`${upstream}${prefix}portal-fonts.css`);
    const fontPath = fontCss.body.toString().match(/url\(([^)]+)\)/)[1];
    const font = await rawResponse(new URL(fontPath, `${upstream}${prefix}portal-fonts.css`));
    assert.ok(font.headers['cache-control'].includes('immutable'));
    const config = await rawResponse(`${upstream}${prefix}tools-settings.json`);
    assert.equal(config.headers['cache-control'], 'no-cache');
  });
  await check('all three hanging configs recover after 10 seconds with safe defaults', async () => {
    const start = Date.now();
    await navigate('json-prettify', jsonInput);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 9500 && elapsed < 19000, `Config timeout elapsed ${elapsed}ms`);
    assert.ok(await evaluate(`document.body.innerText.includes('配置暂不可用')`));
    await input(jsonInput, '{"private":"configuration-retry-sentinel"}');
    await evaluate('window.__keepInput = 42');
    hangConfig = false;
    await evaluate(`Array.from(document.querySelectorAll('button')).find(el => el.textContent.trim() === '重试配置').click()`);
    await waitFor(`!document.body.innerText.includes('配置暂不可用')`);
    assert.equal(await evaluate('window.__keepInput'), 42);
    assert.ok((await evaluate(`document.querySelector('${jsonInput}').value`)).includes('configuration-retry-sentinel'));
  });
  await check('fonts load locally and sensitive JSON is memory only', async () => {
    await evaluate('document.fonts.ready');
    const fonts = await evaluate(`Array.from(document.fonts).filter(font => font.status === 'loaded').map(font => font.family)`);
    assert.ok(fonts.includes('Google Sans'));
    assert.ok(fonts.includes('Google Sans Code'));
    assert.ok(fonts.includes('Noto Sans SC'));
    assert.ok(requests.some(url => url.startsWith(`${origin}${prefix}fonts/`)));
    await noStoredContent(['configuration-retry-sentinel']);
    await send('Page.reload', { ignoreCache: true });
    await waitFor(`!!document.querySelector('${jsonInput}')`);
    assert.ok(!(await evaluate(`document.querySelector('${jsonInput}').value`)).includes('configuration-retry-sentinel'));
  });
  await check('chunk failure requires a manual action and preserves input', async () => {
    await input(jsonInput, '{"private":"chunk-failure-sentinel"}');
    await evaluate(`window.__keepInput = 76; window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))`);
    await waitFor(`document.body.innerText.includes('刷新并清空输入')`);
    assert.equal(await evaluate('window.__keepInput'), 76);
    assert.ok((await evaluate(`document.querySelector('${jsonInput}').value`)).includes('chunk-failure-sentinel'));
  });
  await check('unmounting the iframe clears its JSON input before the next account', async () => {
    await evaluate(`(() => { const frame = document.createElement('iframe'); frame.id = 'account-lifecycle'; frame.src = '${prefix}json-prettify'; frame.hidden = true; document.body.append(frame); })()`);
    await waitFor(`!!document.querySelector('#account-lifecycle').contentDocument?.querySelector('${jsonInput}')`);
    await evaluate(`(() => { const el = document.querySelector('#account-lifecycle').contentDocument.querySelector('${jsonInput}'); el.value = '{"private":"previous-account-sentinel"}'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await noStoredContent(['previous-account-sentinel']);
    await evaluate(`(() => { document.querySelector('#account-lifecycle').remove(); const frame = document.createElement('iframe'); frame.id = 'account-lifecycle'; frame.src = '${prefix}json-prettify'; frame.hidden = true; document.body.append(frame); })()`);
    await waitFor(`!!document.querySelector('#account-lifecycle').contentDocument?.querySelector('${jsonInput}')`);
    assert.ok(!(await evaluate(`document.querySelector('#account-lifecycle').contentDocument.querySelector('${jsonInput}').value`)).includes('previous-account-sentinel'));
    await evaluate(`document.querySelector('#account-lifecycle').remove()`);
  });
  await check('URL and Base64 input never enters query, history, or browser storage', async () => {
    await navigate('base64-string-converter');
    await waitFor(`document.querySelectorAll('textarea').length > 0`);
    await input('textarea', 'base64-private-sentinel');
    await noStoredContent(['base64-private-sentinel']);
    await navigate('url-encoder');
    await input('textarea', 'url-private-sentinel');
    await noStoredContent(['url-private-sentinel']);
    await send('Page.navigate', { url: `${origin}${prefix}base64-string-converter?text=url-injected-sentinel` });
    await waitFor(`location.search === '' && !!document.querySelector('textarea')`);
    assert.ok(!(await evaluate(`document.querySelector('textarea').value`)).includes('url-injected-sentinel'));
  });
  let hsToken;
  const secret = 'test-secret-with-spaces  ';
  await check('HS256 generated signature, correct key, wrong key, tampering', async () => {
    await navigate('jwt-generator', '[data-test-id="jwt-secret"]');
    await input('[data-test-id="jwt-secret"]', secret);
    await input('[data-test-id="jwt-payload"]', '{"sub":"jwt-private-sentinel"}');
    await waitFor(`!!document.querySelector('${tokenSelector}')?.textContent.includes('.')`);
    await new Promise(resolve => setTimeout(resolve, 100));
    hsToken = (await evaluate(`document.querySelector('${tokenSelector}').textContent`)).replace(/\s/g, '');
    const [header, payload, signature] = hsToken.split('.');
    assert.equal(createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url'), signature);
    await noStoredContent([secret, hsToken, 'jwt-private-sentinel']);
    await navigate('jwt-parser', tokenInput);
    await input(tokenInput, hsToken);
    await input(verificationKey, secret);
    await waitFor(`!!document.querySelector('[data-test-id="jwt-valid"]')`);
    await input(verificationKey, 'incorrect-test-secret');
    await waitFor(`!!document.querySelector('[data-test-id="jwt-invalid"]')`);
    await input(verificationKey, secret);
    await input(tokenInput, `${header}.${Buffer.from('{"sub":"tampered"}').toString('base64url')}.${signature}`);
    await waitFor(`!!document.querySelector('[data-test-id="jwt-invalid"]')`);
    await noStoredContent([secret, hsToken]);
  });
  await check('RS256 generated signature, correct key, wrong key, tampering, algorithm confusion', async () => {
    await navigate('jwt-generator', '[data-test-id="jwt-algorithm"]');
    await click('[data-test-id="jwt-algorithm"] .c-select-input');
    await waitFor(`Array.from(document.querySelectorAll('.c-select-dropdown-option')).some(el => el.textContent.includes('RS256'))`);
    await evaluate(`Array.from(document.querySelectorAll('.c-select-dropdown-option')).find(el => el.textContent.includes('RS256')).click()`);
    await waitFor(`document.querySelector('[data-test-id="jwt-public-pem"]')?.value.includes('BEGIN PUBLIC KEY')`);
    await input('[data-test-id="jwt-payload"]', '{"sub":"rs-private-sentinel"}');
    await waitFor(`!!document.querySelector('${tokenSelector}')?.textContent.includes('.')`);
    await new Promise(resolve => setTimeout(resolve, 150));
    const publicKey = await evaluate(`document.querySelector('[data-test-id="jwt-public-pem"]').value`);
    const privateKey = await evaluate(`document.querySelector('[data-test-id="jwt-private-pem"]').value`);
    const token = (await evaluate(`document.querySelector('${tokenSelector}').textContent`)).replace(/\s/g, '');
    const [header, payload, signature] = token.split('.');
    assert.equal(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')), true);
    await noStoredContent([token, privateKey, 'rs-private-sentinel']);
    await navigate('jwt-parser', tokenInput);
    await input(tokenInput, token);
    await input(verificationKey, publicKey);
    await waitFor(`!!document.querySelector('[data-test-id="jwt-valid"]')`);
    const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
    await input(verificationKey, wrongKey);
    await waitFor(`!!document.querySelector('[data-test-id="jwt-invalid"]')`);
    await input(verificationKey, publicKey);
    await input(tokenInput, `${header}.${Buffer.from('{"sub":"changed"}').toString('base64url')}.${signature}`);
    await waitFor(`!!document.querySelector('[data-test-id="jwt-invalid"]')`);
    const hsHeader = Buffer.from('{"alg":"HS256"}').toString('base64url');
    const forged = `${hsHeader}.${payload}.${createHmac('sha256', publicKey).update(`${hsHeader}.${payload}`).digest('base64url')}`;
    await input(tokenInput, forged);
    await waitFor(`!!document.querySelector('[data-test-id="jwt-invalid"]')`);
    await noStoredContent([token, privateKey, publicKey]);
    await send('Page.reload', { ignoreCache: true });
    await waitFor(`!!document.querySelector('${tokenInput}')`);
    assert.equal(await evaluate(`document.querySelector('${verificationKey}').value`), '');
    assert.notEqual(await evaluate(`document.querySelector('${tokenInput}').value`), token);
  });
  await check('all 19 selected tools, search, categories, favorites and mobile layout', async () => {
    const paths = ['json-prettify', 'json-editor', 'json-minify', 'json-diff', 'json-to-yaml-converter', 'yaml-to-json-converter', 'json-to-toml', 'toml-to-json', 'json-to-csv', 'csv-to-json', 'jwt-generator', 'jwt-parser', 'base64-string-converter', 'base64-hex-converter', 'url-encoder', 'date-converter', 'hash-text', 'uuid-generator', 'token-generator'];
    for (const path of paths) {
      await navigate(path, '.tool-heading');
      await waitFor(`!!document.querySelector('.tool-content input, .tool-content textarea, .tool-content .jse-main')`);
    }
    await navigate('');
    assert.equal(await evaluate(`document.querySelectorAll('.tool-tile').length`), 19);
    const desktop = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(join(reportDir, 'desktop-catalog.png'), Buffer.from(desktop.data, 'base64'));
    await evaluate(`(() => { const el = document.querySelector('select[aria-label="工具分类"]'); el.value = 'JSON'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(`document.querySelectorAll('.tool-catalog section').length === 1`);
    assert.equal(await evaluate(`document.querySelector('.tool-catalog h2').textContent`), 'JSON');
    await evaluate(`(() => { const el = document.querySelector('select[aria-label="工具分类"]'); el.value = ''; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await input('input[aria-label="搜索工具"]', 'JWT');
    await waitFor(`document.querySelectorAll('.tool-tile').length === 2`);
    await input('input[aria-label="搜索工具"]', 'ffmpeg');
    await waitFor(`document.body.innerText.includes('没有找到工具')`);
    await input('input[aria-label="搜索工具"]', '');
    await click('.tool-tile button');
    await evaluate(`Array.from(document.querySelectorAll('.tool-picker button')).find(el => el.textContent === '收藏').click()`);
    await waitFor(`document.querySelectorAll('.tool-tile').length === 1`);
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await navigate('json-prettify', jsonInput);
    assert.ok(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
    const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(join(reportDir, 'mobile-json.png'), Buffer.from(screenshot.data, 'base64'));
  });
  await check('tool navigation returns to the catalog in place and legacy About links redirect home', async () => {
    const render = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const key = async (value, code, virtual, modifiers = 0) => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: value, code, windowsVirtualKeyCode: virtual, nativeVirtualKeyCode: virtual, modifiers });
    };
    for (const framed of [false, true]) for (const locale of ['zh-CN', 'en']) for (const width of [1360, 314]) {
      const documentScope = framed ? "document.querySelector('#navigation-frame').contentDocument" : 'document';
      const windowScope = framed ? "document.querySelector('#navigation-frame').contentWindow" : 'window';
      const query = selector => `${documentScope}.querySelector(${JSON.stringify(selector)})`;
      const locationIs = path => `${windowScope}.location.pathname === ${JSON.stringify(prefix + path)}`;
      const catalogReady = `${locationIs('')} && ${documentScope}.querySelectorAll('.tool-tile').length === 19`;
      const mouseClick = async selector => {
        const point = await evaluate(`(() => {const doc=${documentScope};const element=doc.querySelector(${JSON.stringify(selector)});if(!element)throw Error('Missing navigation control');element.scrollIntoView({block:'center'});const rect=element.getBoundingClientRect();const frame=${framed ? "document.querySelector('#navigation-frame').getBoundingClientRect()" : '{left:0,top:0}'};return {x:rect.left+frame.left+rect.width/2,y:rect.top+frame.top+rect.height/2}})()`);
        for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      };
      await evaluate(`localStorage.setItem('open-service:locale', ${JSON.stringify(locale)}); document.cookie='os_locale=${locale}; Path=/';`);
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await send('Page.navigate', { url: origin + (framed ? '/__navigation-host' : prefix) });
      await waitFor(`${framed ? "!!document.querySelector('#navigation-frame')?.contentDocument?.querySelector('.tool-tile') && " : ''}${catalogReady} && ${documentScope}.documentElement.lang === ${JSON.stringify(locale)}`);
      await render();
      const timeOrigin = await evaluate(`${windowScope}.performance.timeOrigin`);
      assert.equal(await evaluate(`${query('[data-test-id="catalog-home"]')}.textContent.trim()`), locale === 'en' ? 'Data tools' : '数据工具');
      assert.equal(await evaluate(`${documentScope}.querySelectorAll('a[href$="/about"], .about-link, .tool-about').length`), 0);
      await mouseClick(`.tool-tile a[href="${prefix}csv-to-json"]`);
      await waitFor(`${locationIs('csv-to-json')} && !!${query('.tool-content textarea')}`);
      await render();
      const returnControl = '[data-test-id="back-to-tools"]';
      assert.equal(await evaluate(`${query(returnControl)}.textContent.trim()`), locale === 'en' ? 'Back to tools' : '返回工具列表');
      assert.equal(await evaluate(`${query(returnControl)}.getAttribute('href')`), prefix);
      assert.equal(await evaluate(`${query(returnControl)}.getAttribute('target')`), null);
      const dimensions = await evaluate(`(() => {const doc=${documentScope};const win=${windowScope};const rect=doc.querySelector(${JSON.stringify(returnControl)}).getBoundingClientRect();return {width:win.innerWidth,scroll:doc.documentElement.scrollWidth,left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,height:win.innerHeight}})()`);
      assert.equal(dimensions.width, width, 'The embedded document must use the actual tested viewport width');
      assert.ok(dimensions.scroll <= dimensions.width && dimensions.left >= 0 && dimensions.right <= dimensions.width && dimensions.top >= 0 && dimensions.bottom <= dimensions.height, JSON.stringify(dimensions));
      const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await writeFile(join(reportDir, `navigation-${framed ? 'iframe' : 'standalone'}-${locale}-${width}.png`), Buffer.from(screenshot.data, 'base64'));
      await mouseClick(returnControl); await waitFor(catalogReady);
      assert.equal(await evaluate(`${windowScope}.performance.timeOrigin`), timeOrigin, 'Catalog return must not reload the application');
      await evaluate(`${windowScope}.history.back()`);
      await waitFor(`${locationIs('csv-to-json')} && !!${query(returnControl)}`);
      await evaluate(`${windowScope}.history.forward()`); await waitFor(catalogReady);
      await mouseClick(`.tool-tile a[href="${prefix}hash-text"]`);
      await waitFor(`${locationIs('hash-text')} && !!${query('.tool-content textarea')}`);
      await evaluate(`${query(returnControl)}.focus()`);
      await key('Tab', 'Tab', 9); await key('Tab', 'Tab', 9, 8);
      assert.equal(await evaluate(`${documentScope}.activeElement === ${query(returnControl)}`), true, 'Return link participates in keyboard navigation');
      await key('Enter', 'Enter', 13); await waitFor(catalogReady);
      await evaluate(`${query('.tool-picker input')}.value='JWT'; ${query('.tool-picker input')}.dispatchEvent(new Event('input',{bubbles:true}))`);
      await waitFor(`${documentScope}.querySelectorAll('.tool-tile').length === 2`);
      await evaluate(`${query('[data-test-id="catalog-home"]')}.focus()`);
      await key('Enter', 'Enter', 13); await waitFor(catalogReady);
      const beforeLegacyNavigation = await evaluate(`${windowScope}.performance.timeOrigin`);
      await evaluate(`${windowScope}.location.assign(${JSON.stringify(prefix + 'about?legacy=1#old')})`);
      await waitFor(`${catalogReady} && ${windowScope}.performance.timeOrigin !== ${beforeLegacyNavigation}`);
      assert.equal(await evaluate(`${windowScope}.location.search + ${windowScope}.location.hash`), '');
      assert.equal(await evaluate(`${documentScope}.querySelectorAll('a[href$="/about"], .about-link, .tool-about').length`), 0);
      navigation.push({ framed, locale, width, ...dimensions, mouseReturn: true, keyboardReturn: true, history: true, legacyRedirect: true });
    }
    const license = await fetch(`${upstream}${prefix}LICENSE.txt`);
    assert.equal(license.status, 200, 'Removing About must preserve the shipped license');
    assert.match(await license.text(), /GNU GENERAL PUBLIC LICENSE/);
  });
  await check('no analytics, public schema catalog, runtime CDN or service worker', async () => {
    assert.deepEqual(blockedRequests, []);
    const external = requests.filter(url => /^https?:/.test(url) && !url.startsWith(origin));
    assert.deepEqual(external, []);
    assert.equal(await evaluate(`navigator.serviceWorker.getRegistrations().then(items => items.length)`), 0);
    assert.deepEqual(exceptions, []);
  });
  await writeFile(join(reportDir, 'report.json'), JSON.stringify({ upstream, passed: true, results, compression, navigation, localRequests: requests.length, externalRequests: blockedRequests }, null, 2));
  console.log(`Browser checks passed: ${results.length}`);
} catch (error) {
  await mkdir(reportDir, { recursive: true });
  await writeFile(join(reportDir, 'report.json'), JSON.stringify({ passed: false, results, error: error.stack, requests, exceptions, blockedRequests }, null, 2));
  try {
    const screenshot = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(reportDir, 'failure.png'), Buffer.from(screenshot.data, 'base64'));
  } catch {}
  throw error;
} finally {
  socket.close();
  browser.kill('SIGTERM');
  if (browser.exitCode === null) await Promise.race([once(browser, 'exit'), new Promise(resolve => setTimeout(resolve, 5000))]);
  if (browser.exitCode === null) browser.kill('SIGKILL');
  proxy.closeAllConnections();
  proxy.close();
  const resolvedProfile = await realpath(profile);
  assert.equal(dirname(resolvedProfile), await realpath(tmpdir()));
  await rm(resolvedProfile, { recursive: true, force: true });
}
