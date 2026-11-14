import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';

const usage = `Isolated Chrome public download measurement (no application changes).
Usage: node tests/measure-public-download.mjs --config target/private-download.json
  [--output target/previews/public-download.json] [--ip PUBLIC_IPV4]
  [--disable-http2]

Paths are relative to the project root; config/output must stay below target.
The config holds private URLs and is never printed. Example (fake URL):
{"origin":"https://example.invalid","public_ip":"203.0.113.1","runs":2,
 "timeout_ms":240000,"samples":[{"label":"1MiB","url":"https://example.invalid/download",
 "expected_bytes":1048576,"expected_sha256":"optional 64-character SHA-256"}]}
HTTP/2 is enabled by default; --disable-http2 provides an HTTP/1.1 comparison.
QUIC is disabled so HTTP/3 does not confound this comparison. Download bodies
stay in browser memory. Timing ends at EOF; SHA-256 work is measured separately.
`;
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) { console.log(usage); process.exit(0); }
const options = {};
for (let i = 0; i < args.length; i++) {
  const flag = args[i];
  if (flag === '--disable-http2') options.http1 = true;
  else if (['--config', '--output', '--ip'].includes(flag) && args[i + 1]) options[flag.slice(2)] = args[++i];
  else throw new Error('Unknown or incomplete argument; use --help');
}
assert.ok(options.config, 'A private --config file is required; use --help');
const project = path.resolve(import.meta.dirname, '../../..');
assert.equal(await realpath(project), project, 'Project path cannot redirect');
async function safeDirectory(directory, create = false) {
  const relative = path.relative(project, directory);
  assert.ok(!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
  let current = project;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try { await lstat(current); } catch (error) { if (create && error.code === 'ENOENT') await mkdir(current); else throw error; }
    const metadata = await lstat(current);
    assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink(), 'Measurement directory cannot be a link');
    assert.equal(await realpath(current), current, 'Measurement directory cannot redirect');
  }
  return current;
}
async function targetFile(input, createParent = false) {
  const file = path.resolve(project, input);
  const relative = path.relative(path.join(project, 'target'), file);
  assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep), 'Measurement files must stay below project target');
  await safeDirectory(path.dirname(file), createParent);
  try {
    const metadata = await lstat(file);
    assert.ok(metadata.isFile() && !metadata.isSymbolicLink(), 'Measurement file cannot be a link');
    assert.equal(await realpath(file), file, 'Measurement file cannot redirect');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return file;
}
let config;
try { config = JSON.parse(await readFile(await targetFile(options.config), 'utf8')); }
catch { throw new Error('Could not read valid measurement config under project target'); }
let origin;
try { origin = new URL(config.origin); } catch { throw new Error('Config origin must be a valid HTTPS origin'); }
assert.ok(origin.protocol === 'https:' && origin.pathname === '/' && !origin.search && !origin.hash && !origin.username && !origin.password, 'Config origin must be an HTTPS origin without a path or credentials');
const publicIp = options.ip || config.public_ip;
if (publicIp) assert.equal(isIP(publicIp), 4, 'Pinned public IP must be IPv4');
const runs = config.runs ?? 1;
const timeout = config.timeout_ms ?? 240000;
assert.ok(Number.isInteger(runs) && runs > 0 && runs <= 10, 'Runs must be between 1 and 10');
assert.ok(Number.isInteger(timeout) && timeout >= 1000 && timeout <= 600000, 'Timeout must be between 1 and 600 seconds');
assert.ok(Array.isArray(config.samples) && config.samples.length > 0, 'At least one sample is required');
for (const sample of config.samples) {
  assert.ok(typeof sample.label === 'string' && /^[\p{L}\p{N}_. -]{1,64}$/u.test(sample.label), 'Use a short label without URL/path characters');
  let url; try { url = new URL(sample.url); } catch { throw new Error('A sample URL is invalid'); }
  assert.ok(url.origin === origin.origin && !url.username && !url.password && !url.hash, 'Sample URLs must use the configured HTTPS origin');
  assert.ok(Number.isSafeInteger(sample.expected_bytes) && sample.expected_bytes > 0 && sample.expected_bytes <= 64 * 1024 ** 2, 'Expected sample size must be between 1 byte and 64 MiB');
  if (sample.expected_sha256 !== undefined) assert.match(sample.expected_sha256, /^[a-fA-F0-9]{64}$/, 'Expected SHA-256 must be hexadecimal');
}
const reportFile = await targetFile(options.output || 'target/previews/public-download-chrome.json', true);
assert.notEqual(await realpath(await targetFile(options.config)), reportFile, 'Output must not overwrite private config');
const runtime = await safeDirectory(path.join(project, 'target', 'public-download-browser'), true);
const profile = await mkdtemp(path.join(runtime, 'chrome-'));
const browserPath = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
assert.ok(browserPath, 'Chrome/Edge is required; or set CHROME_PATH');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  const pending = new Map(); const listeners = new Map(); let next = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const entry = pending.get(message.id); pending.delete(message.id);
      if (message.error) entry?.reject(new Error(message.error.message)); else entry?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => { for (const entry of pending.values()) entry.reject(new Error('Chrome connection closed')); pending.clear(); });
  return {
    send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    on(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    close() { socket.close(); },
  };
}
const round = (value) => Math.round(value * 100) / 100;
const report = { measured_at: new Date().toISOString(), origin: origin.origin, pinned_public_ip: publicIp || null, http2_enabled: !options.http1, quic_enabled: false, cache_disabled: true, samples: [] };
const save = async () => writeFile(reportFile, JSON.stringify(report, null, 2));
let browser; let browserCdp; let page; let active;
try {
  browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions', '--disable-breakpad', '--disable-crash-reporter', '--disable-quic', ...(options.http1 ? ['--disable-http2'] : []), '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', ...(publicIp ? [`--host-resolver-rules=MAP ${origin.hostname} ${publicIp}`] : []), `--user-data-dir=${profile}`, `--disk-cache-dir=${path.join(profile, 'cache')}`, `--crash-dumps-dir=${path.join(profile, 'crashes')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
  const endpoint = await new Promise((resolve, reject) => {
    let text = ''; const timer = setTimeout(() => reject(new Error('Chrome did not start')), 15000);
    browser.once('error', (error) => { clearTimeout(timer); reject(error); });
    browser.stderr.on('data', (chunk) => { text += chunk; const match = text.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  browserCdp = await connect(endpoint);
  const debugging = new URL(endpoint).origin.replace('ws:', 'http:');
  const targets = await (await fetch(`${debugging}/json/list`)).json();
  page = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
  for (const domain of ['Page', 'Runtime', 'Network']) await page.send(`${domain}.enable`);
  await page.send('Network.setCacheDisabled', { cacheDisabled: true });
  await page.send('Network.setBypassServiceWorker', { bypass: true });
  await page.send('Runtime.addBinding', { name: 'downloadProgress' });
  page.on('Runtime.bindingCalled', ({ name, payload }) => {
    if (name !== 'downloadProgress' || !active) return;
    try { const progress = JSON.parse(payload); console.log(JSON.stringify({ event: 'progress', label: active.label, run: active.run, bytes: progress.bytes, elapsed_ms: round(progress.elapsed_ms) })); } catch {}
  });
  page.on('Network.responseReceived', ({ type, response }) => {
    if (!active || type !== 'Fetch') return;
    const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]));
    active.network.push({ status: response.status, protocol: response.protocol, remote_ip: response.remoteIPAddress, remote_port: response.remotePort, connection_reused: response.connectionReused, connection_id: response.connectionId, from_disk_cache: response.fromDiskCache || false, from_service_worker: response.fromServiceWorker || false, content_encoding: headers['content-encoding'] || 'identity', content_length: headers['content-length'] || null });
  });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] });
  page.on('Fetch.requestPaused', async ({ requestId }) => {
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body: Buffer.from('<!doctype html><meta charset="utf-8"><title>Download measurement</title>').toString('base64') }).catch(() => {});
  });
  await page.send('Page.navigate', { url: origin.origin + '/__isolated_download_measurement__' });
  await page.send('Runtime.evaluate', { expression: `if(location.origin!==${JSON.stringify(origin.origin)})throw new Error('Measurement origin is not ready')` });
  for (const sample of config.samples) {
    for (let run = 1; run <= runs; run++) {
      active = { label: sample.label, run, expected_bytes: sample.expected_bytes, network: [] };
      console.log(JSON.stringify({ event: 'start', label: sample.label, run, expected_bytes: sample.expected_bytes, http2_enabled: !options.http1 }));
      const measured = await page.send('Runtime.evaluate', { expression: `(async () => {
        const started=performance.now();const controller=new AbortController();
        const timer=setTimeout(()=>controller.abort(),${timeout});let bytes=0;let headerTime;let firstByte;let lastProgress=started;
        try {
          const response=await fetch(${JSON.stringify(sample.url)},{signal:controller.signal,cache:'no-store',credentials:'omit'});headerTime=performance.now();
          if(!response.ok||!response.body)return {ok:false,error:'HTTP '+response.status,http_status:response.status,bytes:0,elapsed_ms:performance.now()-started};
          const reader=response.body.getReader();const chunks=[];
          while(true){const part=await reader.read();if(part.done)break;firstByte??=performance.now();bytes+=part.value.length;
            if(bytes>${64 * 1024 ** 2}){await reader.cancel();return {ok:false,error:'Response exceeded 64 MiB measurement limit',bytes,elapsed_ms:performance.now()-started};}
            chunks.push(part.value);const now=performance.now();if(now-lastProgress>=10000){window.downloadProgress(JSON.stringify({bytes,elapsed_ms:now-started}));lastProgress=now;}
          }
          const ended=performance.now();clearTimeout(timer);
          const body=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.length;}
          const hashStart=performance.now();const digest=await crypto.subtle.digest('SHA-256',body);const hashEnd=performance.now();
          const sha256=[...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('');
          const resource=performance.getEntriesByName(${JSON.stringify(sample.url)}).at(-1);
          return {ok:true,http_status:response.status,bytes,headers_ms:headerTime-started,first_byte_ms:firstByte?firstByte-started:null,elapsed_ms:ended-started,
            body_ms:firstByte?ended-firstByte:null,sha256,hash_ms:hashEnd-hashStart,resource:resource?{protocol:resource.nextHopProtocol,transfer_bytes:resource.transferSize,encoded_body_bytes:resource.encodedBodySize,decoded_body_bytes:resource.decodedBodySize}:null};
        }catch{return {ok:false,error:controller.signal.aborted?'Timeout':'Network/read failure',bytes,elapsed_ms:performance.now()-started};}finally{clearTimeout(timer);}
      })()`, awaitPromise: true, returnByValue: true });
      const result = measured.exceptionDetails ? { ok: false, error: 'Browser measurement failed' } : measured.result.value;
      Object.assign(active, result);
      active.size_matches = result.bytes === sample.expected_bytes;
      active.hash_matches = sample.expected_sha256 ? result.sha256 === sample.expected_sha256.toLowerCase() : null;
      active.verified = result.ok && active.size_matches && active.hash_matches !== false;
      if (result.elapsed_ms > 0) active.kib_per_second = round(result.bytes / 1024 / (result.elapsed_ms / 1000));
      if (result.body_ms > 0) active.body_kib_per_second = round(result.bytes / 1024 / (result.body_ms / 1000));
      for (const name of ['headers_ms', 'first_byte_ms', 'elapsed_ms', 'body_ms', 'hash_ms']) if (typeof active[name] === 'number') active[name] = round(active[name]);
      report.samples.push(active);
      console.log(JSON.stringify({ event: 'result', ...active }));
      active = null; await save();
    }
  }
  report.all_verified = report.samples.every((sample) => sample.verified);
  await save();
  if (!report.all_verified) process.exitCode = 1;
} finally {
  page?.close();
  if (browserCdp) { await browserCdp.send('Browser.close').catch(() => {}); browserCdp.close(); }
  if (browser?.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(5000)]); if (browser.exitCode === null) browser.kill(); }
  const resolvedProfile = await realpath(profile);
  assert.ok(path.dirname(resolvedProfile) === runtime && path.basename(resolvedProfile).startsWith('chrome-'));
  await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
