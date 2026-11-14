import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

const project = path.resolve(import.meta.dirname, '..');
const output = path.join(project, 'target', 'previews');
const browserPath = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(existsSync);
if (!browserPath) throw new Error('Install Chrome/Edge or set CHROME_PATH to generate the preview screenshots');

for (const directory of [project, path.join(project, 'target'), output]) {
  try { await lstat(directory); } catch (error) { if (error.code === 'ENOENT') await mkdir(directory); else throw error; }
  const metadata = await lstat(directory);
  assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink(), 'Preview paths cannot be links');
  assert.equal(path.relative(directory, await realpath(directory)), '', 'Preview paths cannot redirect');
}

async function run(program, args, options = {}) {
  const child = spawn(program, args, { cwd: project, windowsHide: true, stdio: 'inherit', ...options });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`${program} exited with ${code}`);
}

if (!process.argv.includes('--screenshots-only')) {
  await run('cargo', ['run', '--locked', '-p', 'open-service-core', '--example', 'preview_emails'], {
    env: { ...process.env, TEMP: output, TMP: output, TMPDIR: output },
  });
}

for (const name of ['invite', 'verification']) {
  const html = await readFile(path.join(output, `${name}.html`), 'utf8');
  assert.ok(html.includes('friend@example.invalid') && html.includes('https://example.invalid/'));
  assert.ok(!html.includes('{{'), 'Production renderer must fill all preview variables');
  assert.ok(!html.includes('fonts.googleapis.com'), 'Email must not depend on external font stylesheets');
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) return;
    const callback = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) callback?.reject(new Error(message.error.message));
    else callback?.resolve(message.result);
  });
  socket.addEventListener('close', () => { for (const callback of pending.values()) callback.reject(new Error('Browser closed')); pending.clear(); });
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const messageId = ++id;
        pending.set(messageId, { resolve, reject });
        socket.send(JSON.stringify({ id: messageId, method, params }));
      });
    },
    close() { socket.close(); },
  };
}

async function safeWrite(filename, bytes) {
  const destination = path.join(output, filename);
  try { assert.ok((await lstat(destination)).isFile() && !(await lstat(destination)).isSymbolicLink()); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(destination, bytes);
}

const profile = await mkdtemp(path.join(output, 'chrome-'));
const fontRoot = path.join(project, 'gateway', 'web', 'public', 'fonts');
assert.equal(await realpath(fontRoot), fontRoot);
const fontStyles = await readFile(path.join(project, 'gateway', 'web', 'src', 'fonts.css'), 'utf8');
const previewServer = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (/^\/(invite|verification)\.html$/.test(pathname)) {
      const html = await readFile(path.join(output, pathname.slice(1)), 'utf8');
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(html.replace('</head>', `<style>${fontStyles}</style></head>`));
      return;
    }
    const match = pathname.match(/^\/fonts\/(google-sans|google-sans-code|noto-sans-sc)\/([a-zA-Z0-9_.-]+\.woff2)$/);
    if (match) {
      const file = path.join(fontRoot, match[1], match[2]);
      assert.equal(await realpath(file), file);
      assert.ok((await lstat(file)).isFile());
      response.writeHead(200, { 'Content-Type': 'font/woff2' });
      response.end(await readFile(file));
      return;
    }
  } catch {}
  response.writeHead(404); response.end();
});
await new Promise((resolve) => previewServer.listen(0, '127.0.0.1', resolve));
const previewOrigin = `http://127.0.0.1:${previewServer.address().port}`;
let browser;
let browserCdp;
let page;
try {
  browser = spawn(browserPath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-breakpad', '--disable-crash-reporter', '--disable-component-update',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`,
    `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
  const debuggingUrl = await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('Chrome debugging endpoint did not start')), 15000);
    browser.once('error', (error) => { clearTimeout(timer); reject(error); });
    browser.stderr.on('data', (chunk) => {
      text += chunk.toString();
      const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  browserCdp = await connect(debuggingUrl);
  const endpoint = new URL(debuggingUrl).origin.replace('ws:', 'http:');
  const targets = await (await fetch(`${endpoint}/json/list`)).json();
  page = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: ['*example.invalid*', '*fonts.googleapis.com*', '*fonts.gstatic.com*'] });

  for (const name of ['invite', 'verification']) {
    for (const [size, width] of [['desktop', 840], ['mobile', 390]]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await page.send('Page.navigate', { url: `${previewOrigin}/${name}.html` });
      const ready = await page.send('Runtime.evaluate', { expression: `(async () => {
        if (document.readyState !== 'complete') await new Promise(resolve => window.addEventListener('load',resolve,{once:true}));
        await Promise.all([
          document.fonts.load('500 16px "Google Sans"', 'Open-Service'),
          document.fonts.load('600 30px "Google Sans Code"', 'R7K9M2'),
          document.fonts.load('400 14px "Noto Sans SC"', '账号已开通'),
        ]);
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return {
          width:document.documentElement.scrollWidth, height:document.body.getBoundingClientRect().height, text:document.body.innerText,
          fonts:[['Google Sans',500,'Open-Service'],['Google Sans Code',600,'R7K9M2'],['Noto Sans SC',400,'账号已开通']].map(([family,weight,text]) => ({ family, checked:document.fonts.check(weight+' 16px "'+family+'"',text), loaded:[...document.fonts].some(face => face.family.replaceAll('"','').replaceAll("'",'') === family && face.status === 'loaded') })),
        };
      })()`, awaitPromise: true, returnByValue: true });
      if (ready.exceptionDetails) throw new Error(ready.exceptionDetails.exception?.description || 'Preview font loading failed');
      assert.ok(ready.result.value.text.includes('friend@example.invalid'));
      assert.ok(ready.result.value.fonts.every(font => font.checked && font.loaded), `Preview font faces: ${JSON.stringify(ready.result.value.fonts)}`);
      assert.ok(ready.result.value.width <= width, `${name}/${size} has horizontal overflow`);
      const height = Math.ceil(ready.result.value.height);
      const image = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } });
      await safeWrite(`${name}-${size}.png`, Buffer.from(image.data, 'base64'));
      console.log(`${name}-${size}.png: ${width} × ${height}; loaded local Google Sans, Google Sans Code, Noto Sans SC`);
    }
  }
} finally {
  page?.close();
  if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
  if (browser && browser.exitCode === null) {
    await Promise.race([once(browser, 'exit'), new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (browser.exitCode === null) browser.kill();
  }
  await new Promise((resolve) => previewServer.close(resolve));
  const resolved = await realpath(profile);
  if (path.dirname(resolved) === output && path.basename(resolved).startsWith('chrome-')) {
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
