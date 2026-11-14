// Run with the Docker tools image; temporary account credentials arrive on stdin.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const settings = JSON.parse(Buffer.concat(chunks).toString());
chunks.length = 0;
assert.equal(settings.isolated, true, 'This test only writes to an isolated test stack');
const origin = new URL(settings.base).origin;
assert.ok(new URL(origin).hostname.startsWith('open-service-test-core-'), 'Use an isolated Core container');
const accounts = settings.accounts;
settings.accounts = undefined;
assert.ok(accounts?.length >= (settings.mobileOnly ? 1 : 2), 'Temporary test accounts are required');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const report = { ok: false, mode: settings.mobileOnly ? 'mobile-json' : 'full', checks: [] };
let browser; let browserCdp; let page; let contextId; let profile; let output; let loggedIn = false;

async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  const pending = new Map(); const listeners = new Map(); let next = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const entry = pending.get(message.id); if (!entry) return;
      clearTimeout(entry.timer); pending.delete(message.id);
      if (message.error) entry.reject(new Error('Browser command failed: ' + entry.method));
      else entry.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Browser connection closed')); }
    pending.clear();
  });
  return {
    send(method, params = {}) {
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Browser command timed out: ' + method)); }, 30000);
        pending.set(id, { resolve, reject, timer, method }); socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    close() { socket.close(); },
  };
}

async function safeDirectory(candidate) {
  const root = await realpath('/workspace');
  const absolute = path.resolve(candidate);
  assert.ok(absolute.startsWith(root + '/target/'), 'Browser output stays inside the project target directory');
  let current = root;
  for (const part of path.relative(root, absolute).split(path.sep)) {
    current = path.join(current, part);
    try { await mkdir(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const metadata = await lstat(current);
    assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink());
    assert.equal(await realpath(current), current);
  }
  return absolute;
}

try {
  output = await safeDirectory(process.env.TOOLBOX_BROWSER_OUTPUT || '/workspace/target/toolbox-browser');
  const pngPath = path.resolve(settings.png);
  assert.ok(pngPath.startsWith('/workspace/fixtures/'), 'Use a project fixture mounted inside the test container');
  assert.equal(await realpath(pngPath), pngPath);
  assert.ok((await lstat(pngPath)).isFile());
  const png = await readFile(pngPath);
  assert.ok(png.length > 8 && png.length < 8 * 1024 ** 2 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'A real bounded PNG fixture is required');
  profile = await mkdtemp(path.join(output, 'profile-'));
  browser = spawn(process.env.CHROME_PATH || '/usr/local/bin/chromium-test', [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-background-networking', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`,
    `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMPDIR: profile, TMP: profile, TEMP: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let text = ''; const timer = setTimeout(() => reject(new Error('Chromium did not start')), 15000);
    browser.once('error', () => { clearTimeout(timer); reject(new Error('Chromium could not start')); });
    browser.stderr.on('data', (block) => { text += block; const match = text.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  browserCdp = await connect(endpoint);
  contextId = (await browserCdp.send('Target.createBrowserContext')).browserContextId;
  const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
  const targets = await (await fetch(new URL(endpoint).origin.replace('ws:', 'http:') + '/json/list')).json();
  page = await connect(targets.find((target) => target.id === targetId).webSocketDebuggerUrl);
  for (const domain of ['Page', 'Network', 'Runtime']) await page.send(domain + '.enable');
  await page.send('Network.setCacheDisabled', { cacheDisabled: true });
  const requests = []; const responses = []; const errors = []; const external = [];
  page.on('Network.requestWillBeSent', ({ request }) => {
    const url = new URL(request.url);
    if (['http:', 'https:'].includes(url.protocol)) {
      if (url.origin !== origin) external.push(url.hostname);
      else requests.push({ method: request.method, path: url.pathname });
    }
  });
  page.on('Network.responseReceived', ({ response }) => {
    const url = new URL(response.url);
    if (url.origin === origin) responses.push({ path: url.pathname, status: response.status });
  });
  page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(exceptionDetails.text));
  const evaluate = async (expression) => {
    const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error('Browser script failed');
    return result.result.value;
  };
  const waitFor = async (name, expression, timeout = 45000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await evaluate(expression)) return; } catch {} await pause(120); }
    throw new Error('Browser condition timed out: ' + name);
  };
  const check = (name, details = {}) => { report.checks.push({ name, ok: true, ...details }); console.log('PASS ' + name); };
  const frame = (tool) => `document.querySelector('#tool-${tool} iframe')`;
  const frameDoc = (tool) => `${frame(tool)}.contentDocument`;
  const click = (documentExpression, selector) => evaluate(`(${documentExpression}).querySelector(${JSON.stringify(selector)}).click()`);
  const clickText = (documentExpression, text, selector = 'button') => evaluate(`(()=>{const el=[...(${documentExpression}).querySelectorAll(${JSON.stringify(selector)})].find(el=>el.textContent.trim()===${JSON.stringify(text)});if(!el)throw Error('Control missing');el.click()})()`);
  const screenshot = async (name) => writeFile(path.join(output, name), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })).data, 'base64'));
  const login = async (account) => {
    await waitFor('login form', `!!document.querySelector('input[type=email]')`);
    await evaluate(`(()=>{const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;for(const [type,value]of ${JSON.stringify([['email', account.email], ['password', account.password]])}){const input=document.querySelector('input[type='+type+']');set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));}document.querySelector('form').requestSubmit()})()`);
    account.email = undefined; account.password = undefined;
    await waitFor('authenticated portal', `!!document.querySelector('#service-navigation') && !!document.querySelector('[title="退出登录"]')`);
    loggedIn = true;
  };
  const openToolbox = async () => {
    await clickText('document', '工具箱', '#service-navigation button');
    await waitFor('default conversion tab', `document.querySelector('#tab-convert')?.getAttribute('aria-selected')==='true'`);
    await waitFor('real conversion upload form', `!!${frameDoc('convert')}.querySelector('#job_id')`);
  };
  const openJson = async () => {
    await clickText('document', '数据工具', '[role=tablist] button');
    await waitFor('IT-Tools catalogue', `!!${frameDoc('data')}.querySelector('a[href$="/json-prettify"]') || !!${frameDoc('data')}.querySelector('[data-test-id="json-input"]')`);
    if (!await evaluate(`!!${frameDoc('data')}.querySelector('[data-test-id="json-input"]')`)) await click(frameDoc('data'), 'a[href$="/json-prettify"]');
    await waitFor('JSON input', `!!${frameDoc('data')}.querySelector('[data-test-id="json-input"]')`);
  };
  const logout = async () => {
    await click('document', '[title="退出登录"]');
    await waitFor('logout removes iframe and returns to login', `!!document.querySelector('input[type=email]') && !document.querySelector('#tool-convert iframe') && !document.querySelector('#tool-data iframe')`);
    loggedIn = false;
  };
  await page.send('Emulation.setDeviceMetricsOverride', settings.mobileOnly
    ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }
    : { width: 1360, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url: origin + '/' });
  await login(accounts[0]); await openToolbox();
  if (settings.mobileOnly) {
    await openJson();
    await evaluate(`Promise.all([document.fonts.ready,${frameDoc('data')}.fonts.ready])`);
    const layout = await evaluate(`(()=>{
      const f=${frame('data')};const d=f.contentDocument;const input=d.querySelector('[data-test-id="json-input"]');const options=d.querySelector('[data-test-id="json-options"]');
      const box=input.getBoundingClientRect();const frameBox=f.getBoundingClientRect();let top=box.top,bottom=box.bottom;
      for(let ancestor=input.parentElement;ancestor;ancestor=ancestor.parentElement){if(/auto|scroll|hidden|clip/.test(d.defaultView.getComputedStyle(ancestor).overflowY)){const r=ancestor.getBoundingClientRect();top=Math.max(top,r.top);bottom=Math.min(bottom,r.bottom)}}
      const visible=Math.max(0,Math.min(innerHeight,frameBox.bottom,frameBox.top+d.documentElement.clientHeight,frameBox.top+bottom)-Math.max(0,frameBox.top,frameBox.top+top));
      const schema=options?.querySelector('.n-select');
      return{portalWidth:document.documentElement.scrollWidth,portalViewport:innerWidth,frameWidth:d.documentElement.scrollWidth,frameViewport:d.documentElement.clientWidth,optionsOpen:options?.open,schemaHidden:!!options&&!options.open&&(!schema||!schema.checkVisibility()),inputTop:frameBox.top+box.top,inputVisibleHeight:visible};
    })()`);
    report.layout = layout;
    assert.equal(layout.optionsOpen, false, 'Format options start closed');
    assert.equal(layout.schemaHidden, true, 'Schema controls stay inside the closed options');
    assert.ok(layout.inputVisibleHeight >= 80, 'At least 80px of JSON input is visible on the first portal screen');
    assert.ok(layout.portalWidth <= layout.portalViewport + 2 && layout.frameWidth <= layout.frameViewport + 2, 'The portal and JSON tool have no horizontal overflow');
    check('mobile_json_first_screen', { layout });
    const text = '{"项目":"手机首屏","count":2}';
    await evaluate(`(()=>{const input=${frameDoc('data')}.querySelector('[data-test-id="json-input"]');input.focus({preventScroll:true});input.setSelectionRange(0,input.value.length)})()`);
    await page.send('Input.insertText', { text });
    await waitFor('JSON accepts mobile typing', `${frameDoc('data')}.querySelector('[data-test-id="json-input"]').value===${JSON.stringify(text)} && ${frameDoc('data')}.body.textContent.includes('count')`);
    await screenshot('mobile-json-first-screen.png');
    check('mobile_json_real_typing');
    await logout();
    assert.deepEqual(external, [], 'The mobile page has no external resource requests');
    assert.deepEqual(errors, [], 'The mobile page has no script exceptions');
    check('mobile_resources_and_browser_errors', { externalRequests: external.length, scriptErrors: errors.length });
    report.ok = true;
  } else {
  check('portal_login_default_convert');
  const jobId = await evaluate(`${frameDoc('convert')}.querySelector('#job_id').value`);
  await evaluate(`(()=>{const d=${frameDoc('convert')};const w=d.defaultView;const transfer=new w.DataTransfer();const bytes=Uint8Array.from(atob(${JSON.stringify(png.toString('base64'))}),c=>c.charCodeAt(0));transfer.items.add(new w.File([bytes],'portal-browser.png',{type:'image/png'}));const input=d.querySelector('input[type=file]');input.files=transfer.files;input.dispatchEvent(new w.Event('change',{bubbles:true}))})()`);
  await waitFor('real PNG upload completed', `!!${frameDoc('convert')}.querySelector('#file-list button')`);
  await evaluate(`${frameDoc('convert')}.querySelector('input[type=search]').focus()`);
  await waitFor('WebP format available', `!!${frameDoc('convert')}.querySelector('.target[data-target=webp]')`);
  await click(frameDoc('convert'), '.target[data-target=webp]');
  await waitFor('conversion can submit', `!${frameDoc('convert')}.querySelector('input[type=submit]').disabled`);
  await click(frameDoc('convert'), 'input[type=submit]');
  await waitFor('real WebP conversion completed', `${frameDoc('convert')}.location.pathname.includes('/results/') && ${frameDoc('convert')}.querySelector('[data-complete]')?.dataset.complete==='true'`);
  await waitFor('converted file can save', `!!${frameDoc('convert')}.querySelector('[data-save-file]')`);
  await click(frameDoc('convert'), '[data-save-file]');
  await waitFor('real Core saves result to Drive', `${frameDoc('convert')}.querySelector('[data-save-file]')?.textContent==='已保存'`);
  assert.ok(responses.some((entry) => entry.path === '/api/toolbox/convert/save' && entry.status === 200), 'The save button must make a successful real Core request');
  check('real_png_webp_and_save_to_drive');
  await screenshot('desktop-convert.png');
  await openJson();
  const sentinel = 'private-browser-input-before-account-switch';
  await evaluate(`(()=>{const d=${frameDoc('data')};const input=d.querySelector('[data-test-id="json-input"]');input.value=${JSON.stringify(JSON.stringify({ private: sentinel, count: 2 }))};input.dispatchEvent(new d.defaultView.Event('input',{bubbles:true}));window.__toolboxDataFrame=${frame('data')};window.__toolboxConvertFrame=${frame('convert')};})()`);
  await waitFor('real JSON tool formats data', `${frameDoc('data')}.querySelector('[data-test-id="json-input"]').value.includes(${JSON.stringify(sentinel)}) && ${frameDoc('data')}.body.textContent.includes('count')`);
  await clickText('document', '格式转换', '[role=tablist] button');
  assert.ok(await evaluate(`window.__toolboxConvertFrame === ${frame('convert')}`), 'Conversion iframe survives tab switching');
  await clickText('document', '数据工具', '[role=tablist] button');
  assert.ok(await evaluate(`window.__toolboxDataFrame === ${frame('data')} && ${frameDoc('data')}.querySelector('[data-test-id="json-input"]').value.includes(${JSON.stringify(sentinel)})`), 'Data iframe and input survive tab switching');
  check('real_json_input_survives_tab_switch');
  const fonts = await evaluate(`(async()=>{const result=[];for(const [name,d]of [['portal',document],['convert',${frameDoc('convert')}],['data',${frameDoc('data')}]]){await d.fonts.ready;for(const [family,text]of [['Google Sans','Open-Service'],['Google Sans Code','123'],['Noto Sans SC','中文']]){const faces=await d.fonts.load('14px "'+family+'"',text);result.push({name,family,loaded:faces.length>0&&faces.every(face=>face.status==='loaded')});}}return result})()`);
  assert.ok(fonts.every((font) => font.loaded), 'All three applications load actual self hosted font faces');
  check('three_app_local_font_faces', { fonts });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }); await pause(300);
  const layout = await evaluate(`(()=>{const result=[{name:'portal',width:document.documentElement.scrollWidth,viewport:innerWidth}];for(const tool of ['convert','data']){const f=document.querySelector('#tool-'+tool+' iframe');const wasHidden=f.closest('[role=tabpanel]').hidden;f.closest('[role=tabpanel]').hidden=false;result.push({name:tool,width:f.contentDocument.documentElement.scrollWidth,viewport:f.contentDocument.documentElement.clientWidth});f.closest('[role=tabpanel]').hidden=wasHidden;}return result})()`);
  assert.ok(layout.every((entry) => entry.width <= entry.viewport + 2), 'Portal and both real applications fit their mobile frames');
  check('mobile_390_no_overflow', { layout });
  await screenshot('mobile-json.png');
  await logout();
  assert.ok(await evaluate(`!window.__toolboxDataFrame.isConnected && !window.__toolboxConvertFrame.isConnected`), 'Logout detaches both previous account iframes');
  await evaluate(`delete window.__toolboxDataFrame;delete window.__toolboxConvertFrame`);
  check('logout_unmounts_both_iframes');
  await login(accounts[1]); await openToolbox();
  assert.ok(await evaluate(`${frameDoc('convert')}.querySelector('#job_id').value!==${JSON.stringify(jobId)} && ${frameDoc('convert')}.querySelector('#file-list').textContent===''`), 'The next account starts with its own empty conversion');
  await click(frameDoc('convert'), 'a[href$="/history"]');
  await waitFor('second account own history', `${frameDoc('convert')}.location.pathname.endsWith('/history')`);
  assert.ok(await evaluate(`!${frameDoc('convert')}.querySelector('a[href$="/results/${jobId}"]')`), 'The previous account job is absent from history');
  const forbiddenJobStatus = await evaluate(`fetch('/toolbox/convert/api/jobs/${jobId}',{credentials:'same-origin'}).then(response=>response.status)`);
  assert.equal(forbiddenJobStatus, 404, 'The previous account job cannot be fetched');
  await openJson();
  assert.ok(await evaluate(`!${frameDoc('data')}.querySelector('[data-test-id="json-input"]').value.includes(${JSON.stringify(sentinel)})`), 'The next account never receives previous JSON input');
  check('second_account_jobs_and_json_are_isolated');
  await logout();
  assert.deepEqual(external, [], 'All resources stay on the Core origin');
  assert.deepEqual(errors, [], 'The real portal and workers must not throw script errors');
  const failures = responses.filter((entry) => entry.status >= 400 && !(entry.path === '/api/auth/me' && entry.status === 401) && !(entry.path === `/toolbox/convert/api/jobs/${jobId}` && entry.status === 404) && entry.path !== '/favicon.ico');
  assert.deepEqual(failures, [], 'Required portal and worker requests must succeed');
  check('resources_and_browser_errors', { externalRequests: external.length, scriptErrors: errors.length, requests: requests.length });
  report.ok = true;
  }
} catch (error) {
  report.error = error.name + ': ' + error.message;
} finally {
  for (const account of accounts) { account.email = undefined; account.password = undefined; }
  if (page && loggedIn) await page.send('Runtime.evaluate', { expression: `fetch('/api/auth/logout',{method:'POST',credentials:'same-origin',signal:AbortSignal.timeout(5000)}).catch(()=>{})`, awaitPromise: true }).catch(() => {});
  page?.close();
  if (browserCdp && contextId) await browserCdp.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {});
  if (browserCdp) await browserCdp.send('Browser.close').catch(() => {});
  browserCdp?.close();
  if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
  if (profile && output) {
    const resolved = await realpath(profile);
    assert.ok(path.dirname(resolved) === output && path.basename(resolved).startsWith('profile-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  if (output) await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
process.exitCode = report.ok ? 0 : 1;
