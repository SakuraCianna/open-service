import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

// Run beside the native preview. Only a newly created, temporary file is shared.
const root = path.resolve(import.meta.dirname, '..');
const phase = process.env.SPEED_TEST_LABEL || (process.argv.includes('--after') ? 'after' : 'before');
assert.match(phase, /^[a-z0-9-]+$/);
const publicBase = new URL(process.env.SPEED_TEST_PUBLIC_URL || 'https://mashiro.tail13585c.ts.net');
assert.equal(publicBase.protocol, 'https:');
const driveBase = 'http://127.0.0.1:3001';
const coreBase = 'http://127.0.0.1:21021';
const sizeMiB = Number(process.env.SPEED_TEST_SIZE_MIB || 16);
assert.ok(Number.isFinite(sizeMiB) && sizeMiB >= 0.25 && sizeMiB <= 64);
const size = Math.round(sizeMiB * 1024 * 1024);
const round = (number) => Math.round(number * 100) / 100;
const report = { measured_at: new Date().toISOString(), phase, sample_bytes: size, downloads: [], pages: [], cleanup: false };
// MagicDNS resolves this machine's name to its own 100.x address. Public DNS
// over HTTPS and a pinned ingress IP keep this measurement on the Funnel path.
const dns = await (await fetch('https://dns.google/resolve?name=' + encodeURIComponent(publicBase.hostname) + '&type=A',
  { signal: AbortSignal.timeout(20000) })).json();
const ingressAddresses = dns.Answer?.filter((answer) => answer.type === 1 && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(answer.data)
  && !/^(?:0|10|127|169\.254|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(answer.data)).map((answer) => answer.data) || [];
const ingress = process.env.SPEED_TEST_PUBLIC_INGRESS || ingressAddresses[0];
assert.ok(ingressAddresses.includes(ingress), 'Ingress override must match public DNS');
assert.ok(ingress, 'Public DNS did not return a Funnel ingress IPv4 address');
report.public_ingress = ingress;
report.public_path = 'Pinned public DNS ingress; original hostname retained for TLS verification';

async function safeDirectory(relative, create = false) {
  let current = root;
  for (const component of ['', ...relative.split('/').filter(Boolean)]) {
    if (component) { assert.ok(!['.', '..'].includes(component)); current = path.join(current, component); }
    try { await lstat(current); } catch (error) {
      if (create && error.code === 'ENOENT') await mkdir(current); else throw error;
    }
    const metadata = await lstat(current);
    assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink(), 'Measurement paths cannot be links');
    assert.equal(path.relative(current, await realpath(current)), '', 'Measurement paths cannot redirect');
    assert.ok(current === root || current.startsWith(root + path.sep));
  }
  return current;
}

async function measure(label, url, options = {}, expectedHash) {
  const started = performance.now();
  let response; let firstByte; let bytes = 0; let failure; let peer;
  const hash = createHash('sha256');
  const target = new URL(url);
  await new Promise((resolve) => {
    const pinned = target.hostname === publicBase.hostname;
    const request = (target.protocol === 'https:' ? https : http).get(target, { headers: options.headers,
      ...(pinned ? { lookup: (_name, settings, done) => settings.all ? done(null, [{ address: ingress, family: 4 }]) : done(null, ingress, 4) } : {}),
      signal: AbortSignal.timeout(120000) }, (result) => {
      peer = result.socket.remoteAddress;
      response = { status: result.statusCode, headers: new Headers(result.headers) };
      result.on('data', (chunk) => { firstByte ??= performance.now(); bytes += chunk.length; hash.update(chunk); });
      result.on('end', resolve);
      result.on('error', (error) => { failure = error.name; resolve(); });
    });
    request.on('error', (error) => { failure = error.name; resolve(); });
  });
  const elapsed = performance.now() - started;
  const digest = hash.digest('hex');
  const result = { label, status: response?.status, bytes, ttfb_ms: round((firstByte || performance.now()) - started),
    elapsed_ms: round(elapsed), MB_per_second: round(bytes / 1e6 / (elapsed / 1000)),
    MiB_per_second: round(bytes / 1048576 / (elapsed / 1000)), KiB_per_second: round(bytes / 1024 / (elapsed / 1000)), Mbit_per_second: round(bytes * 8 / 1e6 / (elapsed / 1000)),
    complete: !failure && (!expectedHash || digest === expectedHash), remote_address: peer, ...(failure ? { error: failure } : {}),
    cache_control: response?.headers.get('cache-control'), content_encoding: response?.headers.get('content-encoding'),
    transfer_encoding: response?.headers.get('transfer-encoding') };
  console.log(JSON.stringify(result));
  return result;
}

await safeDirectory('storage/users');
const output = await safeDirectory('target/diagnostics', true);
for (const [label, base] of [['local', coreBase], ['funnel', publicBase.origin]]) {
  for (let attempt = 1; attempt <= 3; attempt++) report.pages.push(await measure(`${label}-health-${attempt}`, `${base}/api/health`));
  if (process.env.SPEED_TEST_SKIP_ASSETS === '1') continue;
  const html = await (await fetch(base, { signal: AbortSignal.timeout(30000) })).text();
  for (const asset of [...html.matchAll(/(?:src|href)="(\/assets\/[^\"]+)"/g)].map((match) => match[1])) {
    report.pages.push(await measure(`${label}-${asset.endsWith('.css') ? 'css' : 'js'}`, base + asset, { headers: { 'Accept-Encoding': 'gzip, br' } }));
  }
}

const owner = `speedtest-${randomUUID()}`;
const ownerDirectory = path.join(root, 'storage', 'users', owner);
await mkdir(ownerDirectory);
await safeDirectory(`storage/users/${owner}`);
const filename = 'temporary-speed-test.bin';
const sample = randomBytes(size);
const digest = createHash('sha256').update(sample).digest('hex');
const file = await open(path.join(ownerDirectory, filename), 'wx');
try { await file.writeFile(sample); } finally { await file.close(); }
const headers = { 'X-Auth-Email': `${owner}@example.invalid`, 'X-Auth-Role': 'user', 'X-Auth-Storage-Dir': owner, 'X-Auth-Quota-GB': '1' };
let token;
try {
  const response = await fetch(driveBase + '/api/drive/shares', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'personal', path: filename, expires_in_days: 1 }), signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200, 'Unable to prepare the temporary speed test');
  ({ token } = await response.json());
  assert.match(token, /^[A-Za-z0-9]+$/);
  const relative = '/api/public/share/' + token + '/download';
  const routes = [['direct-drive', driveBase], ['local-core-proxy', coreBase], ['public-funnel-1', publicBase.origin]];
  if (process.env.SPEED_TEST_REPEATS !== '1') routes.push(['public-funnel-2', publicBase.origin]);
  for (const [label, base] of routes) {
    report.downloads.push(await measure(label, base + relative, {}, digest));
  }
  const rangeStart = Math.floor(size / 4); const rangeEnd = Math.floor(size / 2);
  report.downloads.push(await measure('public-funnel-range', publicBase.origin + relative,
    { headers: { Range: `bytes=${rangeStart}-${rangeEnd - 1}` } }, createHash('sha256').update(sample.subarray(rangeStart, rangeEnd)).digest('hex')));
} finally {
  const response = await fetch(driveBase + '/api/drive/item?scope=personal&path=' + encodeURIComponent(filename),
    { method: 'DELETE', headers, signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200, 'Temporary sample cleanup failed');
  if (token) {
    const check = await fetch(driveBase + '/api/public/share/' + token + '/info', { signal: AbortSignal.timeout(30000) });
    assert.ok([404, 410].includes(check.status), 'Temporary share must be revoked');
  }
  await safeDirectory(`storage/users/${owner}`);
  await rmdir(ownerDirectory);
  report.cleanup = true;
  await writeFile(path.join(output, `drive-speed-${phase}.json`), JSON.stringify(report, null, 2) + '\n');
}
console.log('Temporary sample and share removed. Report: target/diagnostics/drive-speed-' + phase + '.json');
