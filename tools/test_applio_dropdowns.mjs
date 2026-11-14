import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateSync } from 'node:zlib';

const origin = process.env.APPLIO_DROPDOWN_ORIGIN;
assert.ok(origin && process.env.CHROME_PATH, 'Use the isolated native fixture and Docker Chromium');
const output = '/workspace/target/applio-dropdowns';
const temporary = '/workspace/target/tmp';
for (const directory of [output, temporary]) {
  await mkdir(directory, { recursive: true });
  assert.equal(await realpath(directory), directory);
}
const profile = await mkdtemp(path.join(temporary, 'dropdowns-'));
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const report = { real_gradio: true, selections: [], empty: [], edges: [], screenshots: [], errors: [] };
let browser, socket;

// Decode screenshots in the test runtime so a white gradient over a border is
// detected even when getComputedStyle still reports a solid one-pixel border.
function pngPixels(data) {
  const png = Buffer.from(data, 'base64');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  let width, height, channels;
  const blocks = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at), type = png.toString('ascii', at + 4, at + 8);
    const bytes = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = bytes.readUInt32BE(0); height = bytes.readUInt32BE(4);
      assert.equal(bytes[8], 8); assert.ok([2, 6].includes(bytes[9]));
      channels = bytes[9] === 2 ? 3 : 4;
    } else if (type === 'IDAT') blocks.push(bytes);
    at += length + 12;
  }
  const bytes = inflateSync(Buffer.concat(blocks)), stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  const paeth = (a, b, c) => {
    const p = a + b - c, da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
    return da <= db && da <= dc ? a : db <= dc ? b : c;
  };
  for (let row = 0; row < height; row++) {
    const filter = bytes[row * (stride + 1)];
    assert.ok(filter <= 4);
    for (let column = 0; column < stride; column++) {
      const at = row * stride + column, a = column >= channels ? pixels[at - channels] : 0;
      const b = row ? pixels[at - stride] : 0, c = row && column >= channels ? pixels[at - stride - channels] : 0;
      const predictor = [0, a, b, Math.floor((a + b) / 2), paeth(a, b, c)][filter];
      pixels[at] = (bytes[row * (stride + 1) + column + 1] + predictor) & 255;
    }
  }
  return (x, y) => {
    const at = (Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))) * channels;
    return 255 - (pixels[at] + pixels[at + 1] + pixels[at + 2]) / 3;
  };
}

try {
  browser = spawn(process.env.CHROME_PATH, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, '--disk-cache-dir=' + path.join(profile, 'cache'), 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMP: profile, TEMP: profile, TMPDIR: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(Error('Chrome startup timed out: ' + log)), 15000);
    browser.once('error', reject);
    browser.stderr.on('data', chunk => {
      log += chunk; const match = log.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  const targets = await (await fetch(new URL(endpoint).origin.replace('ws:', 'http:') + '/json/list')).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0; const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const task = pending.get(message.id); pending.delete(message.id);
      message.error ? task?.reject(Error(message.error.message)) : task?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      report.errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const wait = async expression => {
    for (const deadline = Date.now() + 20000; Date.now() < deadline;) {
      if (await evaluate(expression)) return;
      await pause(60);
    }
    throw Error('Timed out: ' + expression);
  };
  const click = async selector => {
    const point = await evaluate(`(() => {const node=document.querySelector(${JSON.stringify(selector)});if(!node)throw Error('Missing control');node.scrollIntoView({block:'center'});const r=node.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Page.navigate', { url: origin });
  await wait(`document.querySelector('#style-model input[role="combobox"]') && window.__openServiceLocaleBridge`);
  await cdp('Page.bringToFront');
  for (const locale of ['zh-CN', 'en']) {
    await evaluate(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:${JSON.stringify(locale)}}}))`);
    await wait(`document.documentElement.lang===${JSON.stringify(locale)}`);
    for (const width of [1360, 314]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width < 640 });
      await click('#style-model input[role="combobox"]');
      await wait(`document.querySelector('#style-model input').getAttribute('aria-expanded')==='true' && document.querySelector('[role="listbox"] [role="option"]')`);
      await evaluate(`document.getElementById(document.querySelector('#style-model input').getAttribute('aria-controls')).scrollTop=0`);
      await wait(`Number(getComputedStyle(document.getElementById(document.querySelector('#style-model input').getAttribute('aria-controls'))).opacity)>=0.99`);
      const menu = await evaluate(`(() => {const input=document.querySelector('#style-model input');const list=document.getElementById(input.getAttribute('aria-controls'));const style=getComputedStyle(list);const option=list.querySelector('[role="option"][data-index="1"]');const r=option.getBoundingClientRect();const hit=document.elementFromPoint(r.x+Math.min(30,r.width/2),r.y+r.height/2);return {items:list.querySelectorAll('[role="option"]').length,visible:r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight,hit:hit===option||option.contains(hit),background:style.backgroundColor,opacity:style.opacity,target:r.toJSON(),hitTag:hit?.tagName,hitClass:hit?.className}})()`);
      assert.equal(menu.items, 30); assert.ok(menu.visible && menu.hit, JSON.stringify(menu));
      const opened = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const openedFilename = path.join(output, `dropdown-${locale}-${width}.png`);
      await writeFile(openedFilename, Buffer.from(opened.data, 'base64')); report.screenshots.push(openedFilename);
      await click('[role="listbox"] [role="option"][data-index="1"]');
      await wait(`document.querySelector('#style-model input').value==='Model 02' && document.querySelector('#style-selection [data-testid="textbox"]').value==='/workspace/models/model-02.pth'`);
      await click('#style-model input[role="combobox"]');
      await wait(`document.querySelector('[role="listbox"] [data-index="29"]')`);
      await evaluate(`document.querySelector('[role="listbox"]').scrollTop=document.querySelector('[role="listbox"]').scrollHeight`);
      await click('[role="listbox"] [role="option"][data-index="29"]');
      await wait(`document.querySelector('#style-model input').value==='Model 30' && document.querySelector('#style-selection [data-testid="textbox"]').value==='/workspace/models/model-30.pth'`);
      report.selections.push({ locale, width, ...menu });
      await evaluate(`document.querySelector('#style-model input').value='';document.querySelector('#style-model input').dispatchEvent(new Event('input',{bubbles:true}))`);
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
      await click('#style-empty input[role="combobox"]');
      assert.equal(await evaluate(`document.querySelector('#style-empty input').value`), '');
      assert.equal(await evaluate(`document.getElementById(document.querySelector('#style-empty input').getAttribute('aria-controls'))?.querySelectorAll('[role="option"]').length || 0`), 0);
      report.empty.push({ locale, width, no_fabricated_options: true });
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
      for (const selector of ['#style-textbox [data-testid="textbox"]', '#style-textarea textarea', '#style-number input[type="number"]']) {
        const frame = await evaluate(`(() => {document.activeElement?.blur();const node=document.querySelector(${JSON.stringify(selector)});node.scrollIntoView({block:'center'});const r=node.getBoundingClientRect();const style=getComputedStyle(node);const fades=[...node.closest('.block').querySelectorAll('.scroll-fade')].map(fade=>({display:getComputedStyle(fade).display,background:getComputedStyle(fade).backgroundImage,rect:fade.getBoundingClientRect().toJSON()}));const parents=[];for(let parent=node.parentElement;parent&&parents.length<7;parent=parent.parentElement){const s=getComputedStyle(parent);parents.push({tag:parent.tagName,classes:parent.className,overflow:s.overflow,radius:s.borderRadius,clip:s.clipPath,mask:s.maskImage})}return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height,color:style.borderBottomColor,fades,parents}})()`);
        await pause(80);
        const shot = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const darkness = pngPixels(shot.data);
        const edge = (horizontal, position, start, length) => {
          let total = 0;
          for (let index = 2; index <= 8; index++) {
            const cross = Math.round(start + length * index / 10);
            let darkest = 0;
            for (let offset = -1; offset <= 1; offset++) {
              const on = Math.round(position) + offset;
              darkest = Math.max(darkest, horizontal ? darkness(cross, on) : darkness(on, cross));
            }
            total += darkest;
          }
          return Math.round(total / 7);
        };
        const edges = { top: edge(true, frame.y, frame.x, frame.width), bottom: edge(true, frame.bottom - 1, frame.x, frame.width),
          left: edge(false, frame.x, frame.y, frame.height), right: edge(false, frame.right - 1, frame.y, frame.height) };
        report.edges.push({ locale, width, selector, frame, edges });
        const values = Object.values(edges);
        if (Math.min(...values) < 40 || Math.max(...values) - Math.min(...values) > 28) {
          await writeFile(path.join(output, 'border-failure.png'), Buffer.from(shot.data, 'base64'));
        }
        assert.ok(Math.min(...values) >= 40, 'Every border remains visible: ' + JSON.stringify({ selector, width, edges }));
        assert.ok(Math.max(...values) - Math.min(...values) <= 28, 'Border must not fade at the bottom/right: ' + JSON.stringify({ selector, width, edges }));
        assert.ok(frame.parents.find(parent => parent.classes.includes('block '))?.overflow === 'visible', 'The border must not be clipped by its component');
        await click(selector);
        const focus = await evaluate(`(() => {const node=document.querySelector(${JSON.stringify(selector)});const style=getComputedStyle(node);return {active:document.activeElement===node,color:style.borderBottomColor,shadow:style.boxShadow}})()`);
        assert.equal(focus.active, true); assert.equal(focus.color, 'rgb(37, 99, 235)');
        assert.match(focus.shadow, /inset/); assert.match(focus.shadow, /1px/);
        report.edges.at(-1).focus = focus;
      }
      await evaluate(`document.querySelector('#style-textbox').scrollIntoView({block:'start'});document.fonts.ready`);
      const image = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const filename = path.join(output, `controls-${locale}-${width}.png`);
      await writeFile(filename, Buffer.from(image.data, 'base64')); report.screenshots.push(filename);
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'), 'No horizontal overflow');
    }
  }
  assert.deepEqual(report.errors, []);
  report.ok = true;
} catch (error) {
  report.ok = false; report.failure = String(error); throw error;
} finally {
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  socket?.close();
  if (browser && browser.exitCode === null) { browser.kill('SIGTERM'); await Promise.race([once(browser, 'exit'), pause(3000)]); }
  if (browser?.exitCode === null) { browser.kill('SIGKILL'); await Promise.race([once(browser, 'exit'), pause(2000)]); }
  if (!browser || browser.exitCode !== null) {
    assert.equal(await realpath(profile), profile); assert.equal(path.dirname(profile), temporary);
    await rm(profile, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({ ok: report.ok, selections: report.selections.length, borders: report.edges.length, screenshots: report.screenshots.length }));
