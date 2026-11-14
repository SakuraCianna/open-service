import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const origin = process.env.APPLIO_PICKER_ORIGIN;
assert.ok(origin && process.env.CHROME_PATH, 'Use the isolated native fixture and Docker SDK Chromium');
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const selections = {
  'voice-model': 'applio/models/selected.pth', index: 'applio/models/selected.index',
  'inference-audio': 'applio/audios/imported.wav', 'blend-a': 'applio/models/selected.pth',
  'blend-b': 'applio/models/original.pth', 'batch-input': 'applio/audios/batch', dataset: 'applio/datasets/samples',
};
let config;
for (let attempt = 0; ; attempt++) {
  try {
    const response = await fetch(origin + '/config', { signal: AbortSignal.timeout(1500) });
    if (response.ok) { config = await response.json(); break; }
  } catch {}
  if (attempt >= 200) throw Error('The isolated native picker fixture is unavailable');
  await pause(300);
}
const props = id => config.components.find(component => component.props.elem_id === id)?.props;
for (const target of Object.keys(selections)) {
  assert.ok(props('fixture-' + target), target);
  for (const source of ['drive', 'upload']) assert.ok(props(`picker-${target}-${source}`));
}
assert.equal(props('fixture-inference-audio').value ?? null, null);
assert.equal(props('fixture-blend-a').value ?? null, null);
assert.equal(props('fixture-blend-b').value ?? null, null);
const output = '/workspace/target/applio-file-picker-native';
const temporary = '/workspace/target/tmp';
for (const folder of [output, temporary]) {
  await mkdir(folder, { recursive: true }); assert.equal(await realpath(folder), folder);
}
const profile = await mkdtemp(path.join(temporary, 'file-picker-'));
let browser, socket;
const errors = [], responses = [], checks = [];
try {
  browser = spawn(process.env.CHROME_PATH, ['--headless=new', '--disable-gpu', '--mute-audio',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, '--disk-cache-dir=' + path.join(profile, 'cache'), 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMP: profile, TEMP: profile, TMPDIR: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(Error('Chromium startup timed out:\n' + log)), 15000);
    browser.once('error', error => { clearTimeout(timer); reject(error); });
    browser.once('exit', code => { clearTimeout(timer); reject(Error('Chromium exited: ' + code + '\n' + log)); });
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
      if (url.startsWith(origin)) responses.push({ path: new URL(url).pathname, status });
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
  const native = expression => evaluate(`document.querySelector('iframe').contentWindow.eval(${JSON.stringify(expression)})`);
  const wait = async (expression, timeout = 20000) => {
    for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
      if (await evaluate(expression)) return;
      await pause(80);
    }
    throw Error('Timed out: ' + expression);
  };
  const waitNative = expression => wait(`document.querySelector('iframe')?.contentWindow.eval(${JSON.stringify(expression)})`);
  const click = async selector => {
    await native(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block:'center'})`);
    const point = await evaluate(`(() => {const frame=document.querySelector('iframe');const node=frame.contentDocument.querySelector(${JSON.stringify(selector)});if(!node)throw Error('Missing button');const a=frame.getBoundingClientRect(),b=node.getBoundingClientRect();if(!b.width||!b.height)throw Error('Hidden button');return{x:a.x+b.x+b.width/2,y:a.y+b.y+b.height/2}})()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };
  const show = async target => {
    const page = target.startsWith('blend') ? 'blender' : target === 'dataset' ? 'training' : 'inference';
    await native(`document.querySelector('.applio-nav-${page}').click()`);
    if (target === 'batch-input') {
      await waitNative(`[...document.querySelectorAll('[role="tab"]')].some(node=>['Batch','批处理'].includes(node.textContent.trim()))`);
      await native(`[...document.querySelectorAll('[role="tab"]')].find(node=>['Batch','批处理'].includes(node.textContent.trim())).click()`);
    } else if (target === 'inference-audio') {
      await waitNative(`[...document.querySelectorAll('[role="tab"]')].some(node=>['Single','单个'].includes(node.textContent.trim()))`);
      await native(`[...document.querySelectorAll('[role="tab"]')].find(node=>['Single','单个'].includes(node.textContent.trim())).click()`);
    }
    await waitNative(`document.querySelector('#picker-${target}-drive')?.getBoundingClientRect().height>0`);
  };
  const request = async (target, source = 'drive') => {
    await show(target);
    const before = await evaluate('requests.length');
    await click(`#picker-${target}-${source}`);
    await wait(`requests.length===${before + 1}`);
    const data = await evaluate('requests.at(-1)');
    assert.equal(data.target, target); assert.equal(data.source, source);
    assert.match(data.requestId, /^[A-Za-z0-9-]{1,80}$/);
    return data;
  };
  const send = data => evaluate(`document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify(data)},location.origin)`);
  const answer = async (request, extra, expected) => {
    const before = await evaluate('acks.length');
    const message = { type: 'open-service:file-picked', requestId: request.requestId, target: request.target, ...extra };
    await send(message); await wait(`acks.length===${before + 1}`);
    const ack = await evaluate('acks.at(-1)');
    assert.equal(ack.target, request.target); assert.equal(ack.requestId, request.requestId); assert.equal(ack.ok, expected);
    return message;
  };
  const values = () => native(`Object.fromEntries(${JSON.stringify(Object.keys(selections))}.map(target=>[target,document.querySelector('#fixture-'+target+' input')?.value??'']))`);
  await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('Network.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('open-service:locale','en')` });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1080, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: origin + '/picker-parent' });
  await waitNative(`window.__openServiceFilePicker && window.__openServiceLocaleBridge?.locale==='en' && document.querySelector('#fixture-voice-model input')`);
  await native(`window.pickerClicks=0;document.querySelector('#open-service-picker-select').addEventListener('click',()=>window.pickerClicks++)`);
  assert.equal((await values())['inference-audio'], '', 'Existing audio is not automatically selected');
  for (const [index, [target, path]] of Object.entries(selections).entries()) {
    const before = await values();
    const data = await request(target, index % 2 ? 'upload' : 'drive');
    await native(`window.__openServiceFilePicker.request('index','drive')`);
    assert.equal((await evaluate('requests.at(-1)')).requestId, data.requestId, 'A second picker cannot replace a pending request');
    const message = await answer(data, { path }, true);
    const basename = path.split('/').at(-1).replace(/\.[^.]+$/, '');
    await waitNative(`document.querySelector('#fixture-${target} input')?.value.includes(${JSON.stringify(basename)})`);
    const after = await values();
    for (const other of Object.keys(selections)) {
      if (other !== target && !(target === 'voice-model' && other === 'index')) assert.equal(after[other], before[other], `${target} preserves ${other}`);
    }
    const clicks = await native('pickerClicks'); const acks = await evaluate('acks.length');
    await send(message); await wait(`acks.length===${acks + 1}`);
    assert.equal(await native('pickerClicks'), clicks, 'Replayed results acknowledge without applying twice');
    checks.push({ target, source: data.source, selected: after[target], replay: true });
  }
  const beforeCancelled = await values();
  const cancelled = await request('inference-audio');
  await answer(cancelled, { cancelled: true }, false);
  assert.deepEqual(await values(), beforeCancelled, 'Cancel preserves all selections');
  for (const unsafe of ['applio/models/../audios/imported.wav', '/workspace/audios/imported.wav',
    'applio/models/selected.index', 'applio/models/G_training.pth']) {
    const data = await request('voice-model'); const before = await values();
    await answer(data, { path: unsafe }, false);
    assert.deepEqual(await values(), before, 'Invalid native selection is atomic');
    await answer(data, { cancelled: true }, false);
  }
  const retry = await request('voice-model');
  await answer(retry, { path: 'applio/models/not-present.pth' }, false);
  await answer(retry, { path: selections['voice-model'] }, true);
  const retryAcks = await evaluate('acks.length'); const retryClicks = await native('pickerClicks');
  await send({ type: 'open-service:file-picked', requestId: retry.requestId, target: retry.target, path: selections['voice-model'] });
  await wait(`acks.length===${retryAcks + 1}`);
  assert.equal(await native('pickerClicks'), retryClicks);
  const held = await request('index'); const acks = await evaluate('acks.length'); const clicks = await native('pickerClicks');
  await send({ type: 'open-service:file-picked', requestId: held.requestId + '-wrong', target: 'index', path: selections.index });
  await send({ type: 'open-service:file-picked', requestId: held.requestId, target: 'blend-a', path: selections['blend-a'] });
  await native(`window.dispatchEvent(new MessageEvent('message',{origin:location.origin,source:window,data:${JSON.stringify({ ...held, type: 'open-service:file-picked', path: selections.index })}}))`);
  await native(`window.dispatchEvent(new MessageEvent('message',{origin:'https://outside.invalid',source:parent,data:${JSON.stringify({ ...held, type: 'open-service:file-picked', path: selections.index })}}))`);
  await pause(250);
  assert.equal(await evaluate('acks.length'), acks); assert.equal(await native('pickerClicks'), clicks);
  await answer(held, { path: selections.index }, true);
  const beforeLocale = await values();
  await native(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'zh-CN'}}))`);
  await waitNative(`document.documentElement.lang==='zh-CN' && document.querySelector('#picker-index-drive')?.textContent.includes('网盘')`);
  assert.deepEqual(await values(), beforeLocale, 'Locale switching preserves selections');
  await show('inference-audio');
  await native(`[...document.querySelectorAll('#applio-conversion-parameters [role="tab"]')].find(node=>['Single','单个'].includes(node.textContent.trim()))?.click()`);
  await waitNative(`document.querySelector('#fixture-output [data-testid="textbox"]')?.value.endsWith('imported_output.wav')`);
  await click('#fixture-clear');
  await waitNative(`document.querySelector('#fixture-inference-audio input')?.value==='' && document.querySelector('#fixture-output [data-testid="textbox"]')?.value===''`);
  for (let attempt = 0; attempt < 2; attempt++) {
    await click('#fixture-refresh'); await pause(550);
    assert.equal((await values())['inference-audio'], '', 'Refreshing after clear never selects an existing audio');
    assert.equal(await native(`document.querySelector('#fixture-output [data-testid="textbox"]')?.value`), '');
  }
  const image = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(output, 'native-file-picker.png'), Buffer.from(image.data, 'base64'));
  assert.deepEqual(errors, [], 'No native JavaScript errors');
  assert.deepEqual(responses.filter(response => response.status >= 500), [], 'No native handler failures');
  const report = { real_gradio: true, seven_targets: checks, pending_request_preserved: true,
    cancelled_selection_preserved: true, unsafe_paths_rejected: 5, failed_request_can_retry: true,
    wrong_request_and_source_ignored: true,
    locale_preserves_selection: true, clear_and_refresh_empty: true, empty_output_path: true,
    automatic_audio_selection: false, exceptions: errors };
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  socket?.close();
  if (browser && browser.exitCode === null) { browser.kill('SIGTERM'); await Promise.race([once(browser, 'exit'), pause(3000)]); }
  if (browser?.exitCode === null) { browser.kill('SIGKILL'); await Promise.race([once(browser, 'exit'), pause(2000)]); }
  if (!browser || browser.exitCode !== null) {
    const resolved = await realpath(profile);
    assert.equal(resolved, profile); assert.equal(path.dirname(resolved), temporary);
    assert.match(path.basename(resolved), /^file-picker-[A-Za-z0-9]+$/);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
