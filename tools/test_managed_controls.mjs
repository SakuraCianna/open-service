import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const origin = process.env.MANAGED_CONTROLS_ORIGIN;
assert.ok(origin, 'MANAGED_CONTROLS_ORIGIN must point to the isolated native fixture');
assert.ok(process.env.CHROME_PATH, 'Run with the Docker SDK Chromium');
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let config;
for (let attempt = 0; ; attempt++) {
  try {
    const response = await fetch(origin + '/config', { signal: AbortSignal.timeout(1500) });
    if (response.ok) { config = await response.json(); break; }
  } catch {}
  if (attempt >= 80) throw Error('The isolated controls fixture is unavailable');
  await pause(300);
}
const initial = id => config.components.find(component => component.props.elem_id === id)?.props;
assert.ok(initial('controls-audio'), 'Native audio component is present in the real config');
assert.equal(initial('controls-audio').value ?? null, null, 'Native audio starts empty with existing files');
assert.ok(initial('controls-audio').choices.some(([name]) => name.includes('sample_test-first')));
assert.equal(initial('controls-output')?.value, '', 'Native output is empty until audio is chosen');
assert.match(initial('controls-model')?.value, /controls-fixture\.pth$/, 'Existing first-model policy is retained');

const output = '/workspace/target/watch-resilience/native-controls';
await mkdir(output, { recursive: true });
assert.equal(await realpath(output), output);
const temporary = '/workspace/target/tmp';
await mkdir(temporary, { recursive: true });
assert.equal(await realpath(temporary), temporary);
const profile = await mkdtemp(path.join(temporary, 'controls-'));
let browser, socket;
const errors = [], requests = [], screenshots = [], styles = [];
try {
  browser = spawn(process.env.CHROME_PATH, ['--headless=new', '--disable-gpu', '--mute-audio',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, '--disk-cache-dir=' + path.join(profile, 'cache'), 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMP: profile, TEMP: profile, TMPDIR: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(Error('Chromium startup timed out:\n' + log)), 15000);
    browser.once('error', error => { clearTimeout(timer); reject(error); });
    browser.once('exit', code => { clearTimeout(timer); reject(Error('Chromium exited before connecting: ' + code + '\n' + log)); });
    browser.stderr.on('data', chunk => {
      log += chunk; const match = log.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  const targets = await (await fetch(new URL(endpoint).origin.replace('ws:', 'http:') + '/json/list')).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let next = 0; const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const task = pending.get(message.id); pending.delete(message.id);
      message.error ? task?.reject(Error(message.error.message)) : task?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    } else if (message.method === 'Network.responseReceived') {
      const { url, status } = message.params.response;
      if (url.startsWith(origin)) requests.push({ url: new URL(url).pathname, status });
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  };
  const wait = async (expression, timeout = 20000) => {
    for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
      if (await evaluate(expression)) return;
      await pause(80);
    }
    throw Error('Timed out: ' + expression + '\n' + await evaluate('document.body.innerText'));
  };
  const click = async selector => {
    const point = await evaluate(`(() => {const node=document.querySelector(${JSON.stringify(selector)});if(!node)throw Error('Missing '+${JSON.stringify(selector)});node.scrollIntoView({block:'center'});const r=node.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };
  const empty = async () => {
    await wait(`document.querySelector('#controls-audio input[role="combobox"]')?.value==='' && document.querySelector('#controls-output [data-testid="textbox"]')?.value===''`);
    assert.equal(await evaluate(`document.querySelector('#controls-audio input').value`), '');
    assert.equal(await evaluate(`document.querySelector('#controls-output [data-testid="textbox"]').value`), '');
  };
  const screenshot = async (locale, width) => {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 640 });
    await evaluate(`document.querySelector('#controls-model').scrollIntoView({block:'start'});Promise.race([document.fonts.ready,new Promise(resolve=>setTimeout(resolve,3000))])`);
    await pause(150);
    const image = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const filename = path.join(output, `native-controls-${locale}-${width}.png`);
    await writeFile(filename, Buffer.from(image.data, 'base64')); screenshots.push(filename);
    const widthReport = await evaluate(`({viewport:innerWidth,scroll:document.documentElement.scrollWidth})`);
    assert.ok(widthReport.scroll <= widthReport.viewport + 1, JSON.stringify(widthReport));
  };
  await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('Network.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','zh-CN')` });
  await cdp('Page.navigate', { url: origin });
  await wait(`window.__openServiceLocaleBridge?.locale==='zh-CN' && document.querySelector('#controls-model input')`);
  await cdp('Page.bringToFront');
  await empty();
  const borderSelectors = [
    '#controls-model .wrap:has(> .wrap-inner input[role="combobox"])',
    '#controls-index .wrap:has(> .wrap-inner input[role="combobox"])',
    '#controls-audio .wrap:has(> .wrap-inner input[role="combobox"])',
    '#controls-textbox [data-testid="textbox"]', '#controls-textarea textarea', '#controls-number input[type="number"]',
  ];
  for (const [locale, language] of [['zh-CN', 'zh-CN'], ['en', 'en']]) {
    await evaluate(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:${JSON.stringify(language)}}}))`);
    await wait(`document.documentElement.lang===${JSON.stringify(locale)}`);
    await empty();
    for (const selector of borderSelectors) {
      const normal = await evaluate(`(() => {document.activeElement?.blur();const node=document.querySelector(${JSON.stringify(selector)});if(!node)throw Error('Missing control');node.scrollIntoView({block:'center'});const style=getComputedStyle(node);return {border:style.borderTopWidth,style:style.borderTopStyle,color:style.borderTopColor,radius:style.borderTopLeftRadius}})()`);
      assert.equal(normal.border, '1px', selector); assert.equal(normal.style, 'solid', selector);
      assert.ok(parseFloat(normal.radius) > 0, selector);
      await click(selector);
      await evaluate(`(() => {const node=document.querySelector(${JSON.stringify(selector)});const input=node.matches('input,textarea')?node:node.querySelector('input');if(document.activeElement!==input)throw Error('Control did not receive focus')})()`);
      await wait(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).borderTopColor==='rgb(37, 99, 235)'`, 3000);
      const focused = await evaluate(`(() => {const style=getComputedStyle(document.querySelector(${JSON.stringify(selector)}));return {color:style.borderTopColor,outline:style.outlineStyle,width:style.outlineWidth}})()`);
      assert.equal(focused.color, 'rgb(37, 99, 235)', selector);
      await evaluate(`document.activeElement?.blur()`);
      styles.push({ locale, selector, normal, focused });
    }
    await screenshot(locale, 1360); await screenshot(locale, 314);
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1000, deviceScaleFactor: 1, mobile: false });
  await click('#controls-refresh');
  await pause(750);
  await empty();

  assert.equal(initial('controls-upload').visible, false, 'Managed imports use the portal uploader');
  // The full picker suite covers the parent handshake and upload/import API.
  // This standalone controls fixture exercises its native selection callback.
  await evaluate(`(() => {const input=document.querySelector('#open-service-picker-input textarea, #open-service-picker-input input');const button=document.querySelector('button#open-service-picker-select, #open-service-picker-select button');if(!input||!button)throw Error('Native picker receiver missing');const setter=Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set;setter.call(input,JSON.stringify({requestId:'controls-fixture',target:'inference-audio',path:'applio/audios/explicit-upload.wav'}));input.dispatchEvent(new Event('input',{bubbles:true}));requestAnimationFrame(()=>button.click())})()`);
  await wait(`document.querySelector('#controls-audio input')?.value.includes('explicit-upload') && document.querySelector('#controls-output [data-testid="textbox"]')?.value.endsWith('explicit-upload_output.wav')`);
  const selected = await evaluate(`document.querySelector('#controls-audio input').value`);
  await click('#controls-refresh'); await pause(750);
  assert.equal(await evaluate(`document.querySelector('#controls-audio input').value`), selected, 'Refreshing choices preserves an explicit upload');
  await evaluate(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'zh-CN'}}))`);
  await wait(`document.documentElement.lang==='zh-CN'`);
  assert.equal(await evaluate(`document.querySelector('#controls-audio input').value`), selected, 'Locale preserves explicit selection');
  await click('#controls-clear'); await empty();
  await click('#controls-refresh'); await pause(750); await empty();
  await cdp('Page.reload');
  await wait(`window.__openServiceLocaleBridge?.locale==='zh-CN' && document.querySelector('#controls-model input')`);
  await empty();
  assert.deepEqual(errors, [], 'Native Gradio runtime errors');
  assert.deepEqual(requests.filter(request => request.status >= 500), [], 'Native handler errors');
  const report = { real_gradio: true, existing_samples_unselected: true, portal_import_selected: selected,
    raw_managed_upload_hidden: true,
    clear_and_refresh_empty: true, locale_preserves_selection: true, reload_empty: true, styles, screenshots, exceptions: errors };
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  socket?.close();
  if (browser && browser.exitCode === null) { browser.kill('SIGTERM'); await Promise.race([once(browser, 'exit'), pause(3000)]); }
  if (browser?.exitCode === null) { browser.kill('SIGKILL'); await Promise.race([once(browser, 'exit'), pause(2000)]); }
  if (!browser || browser.exitCode !== null) {
    const resolved = await realpath(profile);
    assert.equal(resolved, profile); assert.equal(path.dirname(resolved), temporary);
    assert.match(path.basename(resolved), /^controls-[A-Za-z0-9]+$/);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
