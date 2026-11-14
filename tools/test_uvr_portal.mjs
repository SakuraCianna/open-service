import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

const origin = process.env.UVR_PORTAL_ORIGIN;
assert.ok(origin, 'UVR_PORTAL_ORIGIN must point to the isolated fixture');
for (let attempt = 0; ; attempt++) {
  try { if ((await fetch(origin + '/config', { signal: AbortSignal.timeout(1000) })).ok) break; } catch {}
  if (attempt >= 60) throw Error('The isolated UVR fixture is unavailable');
  await new Promise(resolve => setTimeout(resolve, 300));
}
const root = '/workspace/target/interface-flow/uvr-browser';
await mkdir(root, { recursive: true });
assert.equal(await realpath(root), root);
const profile = await mkdtemp(path.join(root, 'profile-'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, socket;
const errors = [];
try {
  browser = spawn(process.env.CHROME_PATH, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, '--disk-cache-dir=' + path.join(profile, 'cache'), 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: profile, TMP: profile, TEMP: profile, TMPDIR: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(Error('Chrome startup timed out')), 15000);
    browser.once('error', reject);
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
    const result = JSON.parse(data);
    if (result.id) {
      const task = pending.get(result.id); pending.delete(result.id);
      result.error ? task?.reject(Error(result.error.message)) : task?.resolve(result.result);
    } else if (result.method === 'Runtime.exceptionThrown') errors.push(result.params.exceptionDetails.exception?.description || result.params.exceptionDetails.text);
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const wait = async expression => {
    for (let end = Date.now() + 20000; Date.now() < end;) {
      if (await evaluate(expression)) return;
      await pause(80);
    }
    throw Error('Timed out: ' + expression);
  };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Page.navigate', { url: origin + '/portal' });
  await wait(`document.querySelector('iframe')?.contentWindow?.__openServiceUVRBridge !== undefined`);
  const send = async (requestId, audioPath) => {
    const expression = `document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify({ type: 'open-service:uvr-select', requestId, path: audioPath })},location.origin)`;
    await evaluate(expression);
    const retry = setInterval(() => { void evaluate(expression).catch(() => {}); }, 700);
    try { await wait(`window.results.some(result=>result.requestId===${JSON.stringify(requestId)})`); }
    finally { clearInterval(retry); }
    return evaluate(`window.results.find(result=>result.requestId===${JSON.stringify(requestId)})`);
  };
  // A same-origin child other than its actual parent must not drive the picker.
  await evaluate(`(()=>{const frame=document.querySelector('iframe');frame.contentWindow.dispatchEvent(new MessageEvent('message',{source:frame.contentWindow,origin:location.origin,data:{type:'open-service:uvr-select',requestId:'spoof',path:'applio/audios/中文/下载(1).wav'}}))})()`);
  await pause(200);
  assert.equal(await evaluate("window.results.filter(result=>result.type==='open-service:uvr-selected').length"), 0);
  assert.equal((await send('valid-audio', 'applio/audios/中文/下载(1).wav')).ok, true);
  await wait(`document.querySelector('iframe').contentDocument.querySelector('#uvr-personal-audio input')?.value.includes('下载(1).wav')`);
  const selected = await evaluate(`document.querySelector('iframe').contentDocument.querySelector('#uvr-personal-audio input').value`);
  for (const [id, value] of [['traversal', 'applio/audios/../下载(1).wav'], ['missing', 'applio/audios/missing.wav'], ['link', 'applio/audios/link.wav']]) {
    assert.equal((await send(id, value)).ok, false);
    assert.equal(await evaluate(`document.querySelector('iframe').contentDocument.querySelector('#uvr-personal-audio input').value`), selected, 'Rejected input must preserve the selection');
  }
  assert.equal(await evaluate(`document.querySelector('iframe').contentDocument.querySelector('#uvr-status').innerText.trim()`), '', 'Handoff must not start GPU separation');
  assert.deepEqual(errors, []);
  const report = { real_gradio: true, selected, rejected: ['spoof', 'traversal', 'missing', 'link'], exceptions: errors };
  await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  socket?.close();
  if (browser && browser.exitCode === null) { browser.kill('SIGTERM'); await Promise.race([once(browser, 'exit'), pause(3000)]); }
}
