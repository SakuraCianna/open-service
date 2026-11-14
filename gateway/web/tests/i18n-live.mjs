// Explicitly opt-in: this script writes only to a dedicated isolated candidate stack.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile, mkdtemp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

assert.equal(process.env.I18N_TEST_ISOLATED, '1');
const root = '/workspace/test-output';
assert.equal(await realpath(root), root);
assert.match(process.argv[2] || '', /^(api|quota(?:-retry\d*)?|browser(?:-retry\d*)?)$/);
const base = process.env.I18N_TEST_BASE;
assert.match(new URL(base).hostname, /^os-test-core-i18n-[a-f0-9]{32}$/);
const catalog = JSON.parse(await readFile('/workspace/catalog.json', 'utf8'));
const report = { ok: false, mode: process.argv[2], run_id: process.env.I18N_TEST_RUN_ID, checks: [] };
report.images = JSON.parse(await readFile(path.join(root, 'context.json'), 'utf8')).images;
const clients = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (data) => createHash('sha256').update(data).digest('hex');
const check = (name, details = {}) => report.checks.push({ name, ...details });
const render = (code, locale, params = {}) => catalog[code][locale].replace(/{{([^}]+)}}/g, (all, name) => Object.hasOwn(params, name) ? String(params[name]) : all);

async function call(name, route, { client, method = 'GET', data, body, headers = {}, expected = 200, locale = client?.locale || 'en' } = {}) {
  const supplied = { 'Accept-Language': locale === 'en' ? 'zh-CN' : 'en', 'x-open-service-locale': locale === 'en' ? 'zh-CN' : 'en', ...headers };
  supplied.Cookie = (client ? 'os_session=' + client.token + '; ' : '') + 'os_locale=' + locale;
  if (method !== 'GET' && method !== 'HEAD') supplied.Origin ??= base;
  if (data !== undefined) { body = JSON.stringify(data); supplied['Content-Type'] = 'application/json'; }
  const started = Date.now();
  const response = await fetch(base + route, { method, body, headers: supplied, redirect: 'manual' });
  const bytes = Buffer.from(await response.arrayBuffer());
  const value = response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes.toString()) : undefined;
  const allowed = Array.isArray(expected) ? expected : [expected];
  assert.ok(allowed.includes(response.status), name + ': HTTP ' + response.status + (value?.code ? ' (' + value.code + ')' : ''));
  check(name, { status: response.status, bytes: bytes.length, seconds: (Date.now() - started) / 1000, ...(value?.code ? { code: value.code } : {}) });
  return { status: response.status, headers: response.headers, bytes, value };
}

function localized(result, locale, kind = 'error') {
  const data = result.value;
  const code = data[kind === 'error' ? 'code' : kind + '_code'];
  const params = data[kind === 'error' ? 'params' : kind + '_params'] || {};
  assert.ok(Object.hasOwn(catalog, code), 'A stable translated code is required');
  assert.equal(data[kind], render(code, locale, params));
  if (kind === 'error') assert.equal(result.headers.get('content-language'), locale);
  return code;
}

async function login(email, locale) {
  const result = await call('login_' + locale, '/api/auth/login', { method: 'POST', data: { email, password: process.env.I18N_TEST_PASSWORD }, locale });
  const client = { token: result.value.token, user: result.value.user, locale };
  assert.equal(client.user.email, email);
  assert.ok(result.headers.get('set-cookie').includes('HttpOnly'));
  assert.ok(!result.headers.get('set-cookie').includes('os_locale='));
  clients.push(client);
  return client;
}

async function driveUpload(client, filename, bytes) {
  const initialized = await call('drive_upload_init_' + client.locale, '/api/drive/upload/init', { client, method: 'POST', data: {
    scope: 'personal', target_dir: '', filename, total_size: bytes.length, file_sha256: sha(bytes),
  } });
  const upload = initialized.value;
  assert.equal(upload.total_chunks, 1);
  await call('drive_upload_chunk_' + client.locale, '/api/drive/upload/chunk/' + upload.upload_id + '/0', {
    client, method: 'PUT', body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
  });
  const completed = await call('drive_upload_complete_' + client.locale, '/api/drive/upload/complete/' + upload.upload_id, { client, method: 'POST' });
  assert.equal(completed.value.file_sha256, sha(bytes));
  return completed.value;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
  return (crc ^ 0xffffffff) >>> 0;
}
function png() {
  const chunk = (name, bytes) => {
    const type = Buffer.from(name); const size = Buffer.alloc(4); size.writeUInt32BE(bytes.length);
    const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(Buffer.concat([type, bytes])));
    return Buffer.concat([size, type, bytes, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(3, 0); header.writeUInt32BE(2, 4); header[8] = 8; header[9] = 2;
  const pixels = Buffer.from([0, 20, 90, 210, 20, 150, 100, 250, 150, 20, 0, 210, 30, 50, 80, 100, 220, 240, 240, 245]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

async function newConversion(client) {
  const page = await call('convert_new_job_' + client.locale, '/toolbox/convert/', { client });
  assert.equal(page.headers.get('cache-control'), 'private, no-store');
  assert.equal(page.headers.get('set-cookie'), null);
  assert.match(page.bytes.toString(), new RegExp('<html[^>]*lang="' + client.locale + '"'));
  const job = Number(page.bytes.toString().match(/name="job_id"[^>]*value="(\d+)"/)?.[1]);
  assert.ok(job > 0);
  const form = new FormData(); form.set('job_id', String(job)); form.set('file', new File([png()], '用户图片.png', { type: 'image/png' }));
  const uploaded = await call('convert_upload_' + client.locale, '/toolbox/convert/upload', { client, method: 'POST', body: form });
  const file = uploaded.value.files[0].id;
  const started = await call('convert_start_' + client.locale, '/toolbox/convert/convert', {
    client, method: 'POST', body: new URLSearchParams({ job_id: String(job), convert_to: 'jpeg,imagemagick', preset: 'balanced', resolution: 'original', quality: '85' }),
    headers: { Accept: 'application/json' }, expected: 202,
  });
  assert.equal(started.value.job_id, job);
  const deadline = Date.now() + 90000;
  while (true) {
    const state = await call('convert_status_' + client.locale, '/toolbox/convert/api/jobs/' + job, { client });
    if (['completed', 'failed', 'partial', 'cancelled', 'interrupted'].includes(state.value.status)) {
      assert.equal(state.value.status, 'completed'); break;
    }
    assert.ok(Date.now() < deadline, 'Conversion timed out'); await pause(200);
  }
  const metadata = await call('convert_file_metadata_' + client.locale, '/toolbox/convert/api/jobs/' + job + '/files/' + file, { client });
  const downloaded = await call('convert_file_download_' + client.locale, '/toolbox/convert/api/jobs/' + job + '/files/' + file + '/download', { client });
  assert.equal(metadata.value.size, downloaded.bytes.length);
  assert.equal(downloaded.bytes.readUInt16BE(0), 0xffd8);
  return { job, file, bytes: downloaded.bytes, metadata: metadata.value };
}

async function api() {
  for (const locale of ['en', 'zh-CN']) {
    const unauthenticated = await call('anonymous_locale_' + locale, '/api/auth/me', { locale, expected: 401 });
    localized(unauthenticated, locale);
  }
  const invalidLocale = await call('invalid_locale_cookie_uses_accept_language', '/api/auth/me', {
    locale: '../../outside', headers: { 'Accept-Language': 'zh-CN;q=0.1,en-US;q=0.9', 'x-open-service-locale': 'zh-CN' }, expected: 401,
  });
  localized(invalidLocale, 'en');
  const a = await login(process.env.I18N_TEST_OWNER, 'en');
  const b = await login(process.env.I18N_TEST_FRIEND, 'zh-CN');
  assert.equal(a.user.role, 'admin'); assert.equal(b.user.role, 'user'); assert.notEqual(a.user.storage_dir, b.user.storage_dir);
  for (let attempt = 0; attempt < 6; attempt++) {
    await Promise.all([a, b].map(async (client) => {
      const result = await call('concurrent_drive_path_' + client.locale, '/api/drive/mkdir', {
        client, method: 'POST', data: { scope: 'personal', path: '../outside' }, expected: 400,
      });
      localized(result, client.locale);
    }));
  }
  const forbidden = await call('friend_admin_forbidden', '/api/admin/users', { client: b, expected: 403 });
  localized(forbidden, b.locale);
  const publicWrite = await call('friend_public_write_forbidden', '/api/drive/mkdir', { client: b, method: 'POST', data: { scope: 'public', path: 'must-not-exist' }, expected: 403 });
  localized(publicWrite, b.locale);
  const aBytes = Buffer.from('Owner A synthetic text. 文件名和内容保持原样。\n');
  const aFile = await driveUpload(a, '共同名称.txt', aBytes);
  const bFile = await driveUpload(b, '共同名称.txt', Buffer.from('Friend B isolated file.\n'));
  assert.equal(aFile.filename, bFile.filename);
  const privateFile = await call('real_drive_download', '/api/drive/download?scope=personal&path=' + encodeURIComponent(aFile.rel_path), { client: a });
  assert.equal(sha(privateFile.bytes), sha(aBytes));
  const ranged = await call('real_drive_range_preserved', '/api/drive/download?scope=personal&path=' + encodeURIComponent(aFile.rel_path), {
    client: a, headers: { Range: 'bytes=0-15', 'Accept-Encoding': 'gzip' }, expected: 206,
  });
  assert.deepEqual(ranged.bytes, aBytes.subarray(0, 16));
  assert.match(ranged.headers.get('content-range'), /^bytes 0-15\//);
  assert.equal(ranged.headers.get('content-encoding'), null);
  const otherFile = await call('real_other_user_download', '/api/drive/download?scope=personal&path=' + encodeURIComponent(aFile.rel_path), {
    client: b, headers: { 'x-auth-email': a.user.email, 'x-auth-storage-dir': a.user.storage_dir, 'x-open-service-user-id': String(a.user.id) },
  });
  assert.notEqual(sha(otherFile.bytes), sha(aBytes));
  const share = await call('real_share_create', '/api/drive/shares', { client: a, method: 'POST', data: { scope: 'personal', path: aFile.rel_path, expires_in_days: 1 } });
  const token = share.value.token;
  const shared = await call('real_public_share_info', '/api/public/share/' + token + '/info', { locale: 'en' });
  assert.equal(shared.value.filename, '共同名称.txt');
  const fixturePath = path.join(root, 'storage/users', a.user.storage_dir, aFile.rel_path);
  assert.ok(fixturePath.startsWith(root + '/storage/users/')); assert.equal(await realpath(fixturePath), fixturePath);
  await writeFile(fixturePath, 'A different synthetic replacement with a different size.');
  const stale = await call('real_replaced_share_rejected', '/api/public/share/' + token + '/info', { locale: 'en', expected: [404, 410] });
  localized(stale, 'en');
  const missing = await call('real_public_missing_zh', '/api/public/share/does-not-exist/info', { locale: 'zh-CN', expected: [404, 410] });
  localized(missing, 'zh-CN');
  for (const client of [a, b]) {
    const probe = await call('real_applio_proxy_locale_' + client.locale, '/applio/gradio/gradio_api/info', {
      client, headers: { 'x-open-service-user-id': '999999', 'x-open-service-storage-dir': '../../outside' },
    });
    assert.equal(probe.value.locale, client.locale);
    assert.equal(probe.value.cookie_present, false); assert.equal(probe.value.authorization_present, false);
    assert.equal(probe.value.user_id, undefined); assert.equal(probe.value.storage_dir, undefined);
  }
  const first = await newConversion(a);
  const converted = await newConversion(b);
  const spoof = { 'x-open-service-user-id': String(a.user.id), 'x-open-service-storage-dir': a.user.storage_dir };
  const privateJob = await call('real_convert_cross_user_rejected', '/toolbox/convert/api/jobs/' + first.job, { client: b, headers: spoof, expected: 404 });
  assert.ok(privateJob.value.code);
  const deniedSave = await call('real_save_cross_user_rejected', '/api/toolbox/convert/save', { client: b, method: 'POST', data: { job_id: first.job, file_id: first.file }, headers: spoof, expected: 404 });
  localized(deniedSave, b.locale);
  const badOrigin = await call('real_save_origin_rejected', '/api/toolbox/convert/save', { client: a, method: 'POST', data: { job_id: first.job, file_id: first.file }, headers: { Origin: 'https://outside.invalid' }, expected: 403 });
  localized(badOrigin, a.locale);
  await quota(a, b, converted);
  report.identities = [a, b].map((client) => ({ id: client.user.id, role: client.user.role, locale: client.locale, storage_dir: client.user.storage_dir }));
  const html = await call('real_portal_html', '/');
  const main = html.bytes.toString().match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(main);
  const script = await call('real_portal_bundle', main);
  report.built_phone_auth_layout_current = script.bytes.toString().includes('p-6 sm:p-8 md:p-10');
}

async function quota(a, b, converted) {
  const usage = await call('real_friend_usage', '/api/drive/files?scope=personal&path=', { client: b });
  const reserve = 1024 ** 3 - usage.value.used_bytes;
  assert.ok(reserve > 0);
  await call('reserve_remaining_quota_without_bytes', '/api/drive/upload/init', {
    client: b, method: 'POST', data: { scope: 'personal', target_dir: '', filename: 'quota-reservation.bin', total_size: reserve, file_sha256: '0'.repeat(64) },
  });
  const quota = await call('real_save_quota_denied', '/api/toolbox/convert/save', {
    client: b, method: 'POST', data: { job_id: converted.job, file_id: converted.file },
    headers: { 'x-auth-role': 'admin', 'x-auth-quota-gb': '700', 'x-open-service-user-id': String(a.user.id), 'x-open-service-storage-dir': a.user.storage_dir }, expected: 413,
  });
  assert.equal(localized(quota, b.locale), 'drive.quota_exceeded');
  await call('real_raise_isolated_quota', '/api/admin/users/' + b.user.id, { client: a, method: 'PATCH', data: { quota_gb: 2 } });
  const saved = await call('real_save_through_core_and_drive', '/api/toolbox/convert/save', { client: b, method: 'POST', data: { job_id: converted.job, file_id: converted.file } });
  localized(saved, b.locale, 'message');
  const drive = await call('real_saved_drive_download', '/api/drive/download?scope=personal&path=' + encodeURIComponent(saved.value.rel_path), { client: b });
  assert.equal(sha(drive.bytes), sha(converted.bytes)); assert.equal(saved.value.size, drive.bytes.length);
  const wrongOwner = await call('real_saved_file_other_account_denied', '/api/drive/download?scope=personal&path=' + encodeURIComponent(saved.value.rel_path), { client: a, expected: 404 });
  localized(wrongOwner, a.locale);
  report.real_save = { job: converted.job, file: converted.file, bytes: drive.bytes.length, sha256: sha(drive.bytes), reserved_bytes: reserve, reservation_writes_large_file: false, same_job_after_quota_change: true };
}

async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  const pending = new Map(); const listeners = new Map(); let next = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const item = pending.get(message.id); pending.delete(message.id);
      if (message.error) item?.reject(new Error(message.error.message)); else item?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => { for (const item of pending.values()) item.reject(new Error('Browser closed')); pending.clear(); });
  return {
    send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    on(method, callback) { listeners.set(method, [...(listeners.get(method) || []), callback]); },
    close() { socket.close(); },
  };
}

async function browser() {
  const a = await login(process.env.I18N_TEST_OWNER, 'en');
  const b = await login(process.env.I18N_TEST_FRIEND, 'zh-CN');
  const shareBytes = Buffer.from('Public synthetic browser fixture. 保持中文文件名。\n');
  const sharedFile = await driveUpload(a, '公开浏览测试.txt', shareBytes);
  const share = await call('browser_share_create', '/api/drive/shares', { client: a, method: 'POST', data: { scope: 'personal', path: sharedFile.rel_path, expires_in_days: 1 } });
  await call('browser_set_isolated_quota_one', '/api/admin/users/' + b.user.id, { client: a, method: 'PATCH', data: { quota_gb: 1 } });
  const profile = await mkdtemp(path.join(root, 'reports/chrome-'));
  const pages = []; const exceptions = []; const external = []; let chrome, control;
  try {
    chrome = spawn(process.env.CHROME_PATH, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-breakpad', '--disable-crash-reporter', '--disable-component-update', '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + profile, '--disk-cache-dir=' + path.join(profile, 'cache'),
      '--crash-dumps-dir=' + path.join(profile, 'crashes'), '--window-size=1360,900', 'about:blank'],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: profile, TMPDIR: profile, TMP: profile, TEMP: profile } });
    const debug = await new Promise((resolve, reject) => {
      let log = ''; const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000);
      chrome.once('error', (error) => { clearTimeout(timer); reject(error); });
      chrome.stderr.on('data', (chunk) => { log += chunk.toString(); const match = log.match(/DevTools listening on (ws:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    control = await connect(debug);
    const debugOrigin = new URL(debug).origin.replace('ws:', 'http:');
    const protocol = await (await fetch(debugOrigin + '/json/protocol')).json();
    assert.ok(protocol.domains.find((domain) => domain.domain === 'Target').commands.some((command) => command.name === 'createBrowserContext'));
    async function open(client, locale, route = '/') {
      const { browserContextId } = await control.send('Target.createBrowserContext');
      const { targetId } = await control.send('Target.createTarget', { url: 'about:blank', browserContextId });
      const targets = await (await fetch(debugOrigin + '/json/list')).json();
      const page = await connect(targets.find((target) => target.id === targetId).webSocketDebuggerUrl);
      pages.push(page); await page.send('Runtime.enable'); await page.send('Page.enable'); await page.send('Network.enable');
      page.on('Runtime.exceptionThrown', (event) => exceptions.push(event.exceptionDetails.exception?.description || event.exceptionDetails.text));
      page.on('Network.requestWillBeSent', ({ request }) => { if (/^https?:/.test(request.url) && !request.url.startsWith(base + '/')) external.push(new URL(request.url).origin); });
      await page.send('Network.setCookies', { cookies: [
        { name: 'os_locale', value: locale, url: base, path: '/', sameSite: 'Lax' },
        ...(client ? [{ name: 'os_session', value: client.token, url: base, path: '/', httpOnly: true, sameSite: 'Lax' }] : []),
      ] });
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'try { if(!localStorage.getItem("open-service:locale"))localStorage.setItem("open-service:locale",' + JSON.stringify(locale) + '); } catch {}' });
      page.evaluate = async (expression) => {
        const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      };
      page.wait = async (expression, timeout = 30000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) { try { if (await page.evaluate(expression)) return; } catch {} await pause(100); }
        const frames = await page.evaluate('[...document.querySelectorAll("iframe")].map(f=>({src:f.getAttribute("src"),body:f.contentDocument?.body?.innerText.slice(0,1500)}))');
        throw new Error('Browser timeout: ' + expression + '\n' + await page.evaluate('document.body.innerText.slice(0,2000)') + '\nframes=' + JSON.stringify(frames));
      };
      page.click = async (text) => {
        await page.wait('[...document.querySelectorAll("button")].some(node=>node.textContent.trim()===' + JSON.stringify(text) + ')');
        return page.evaluate('(() => {const button=[...document.querySelectorAll("button")].find(node=>node.textContent.trim()===' + JSON.stringify(text) + ');if(!button)throw Error("Button not found");button.click()})()');
      };
      page.inside = (selector, body) => page.evaluate('(async()=>{const f=document.querySelector(' + JSON.stringify(selector) + ');const d=f?.contentDocument;const w=f?.contentWindow;' + body + '})()');
      page.insideExpression = (selector, body) => '(async()=>{const f=document.querySelector(' + JSON.stringify(selector) + ');const d=f?.contentDocument;const w=f?.contentWindow;' + body + '})()';
      page.screenshot = async (name) => { const image = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(path.join(root, 'reports', name), Buffer.from(image.data, 'base64')); };
      await page.send('Page.navigate', { url: base + route });
      return page;
    }
    const en = await open(a, 'en');
    const zh = await open(b, 'zh-CN');
    await en.wait('document.body.innerText.includes("i18n-owner@example.invalid") && document.documentElement.lang==="en"');
    await zh.wait('document.body.innerText.includes("i18n-friend@example.invalid") && document.documentElement.lang==="zh-CN"');
    await en.click('Toolbox'); await en.click('Data tools');
    const dataFrame = '#tool-data iframe';
    await en.wait(en.insideExpression(dataFrame, 'return !!d?.querySelector("a[href*=json-prettify], [data-test-id=json-input]");'));
    await en.inside(dataFrame, 'if(!d.querySelector("[data-test-id=json-input]"))d.querySelector("a[href*=json-prettify]").click();');
    await en.wait(en.insideExpression(dataFrame, 'return !!d?.querySelector("[data-test-id=json-input]") && d.documentElement.lang==="en";'));
    const jsonInput = '{"中文":"User content stays unchanged","n":27}';
    await en.inside(dataFrame, 'const el=d.querySelector("[data-test-id=json-input]");el.value=' + JSON.stringify(jsonInput) + ';el.dispatchEvent(new w.Event("input",{bubbles:true}));el.dispatchEvent(new w.Event("change",{bubbles:true}));window.__liveDataFrame=f;');
    await en.click('中文');
    await en.wait(en.insideExpression(dataFrame, 'return d?.documentElement.lang==="zh-CN";'));
    assert.equal(await zh.evaluate('document.documentElement.lang'), 'zh-CN');
    assert.equal(await en.inside(dataFrame, 'return f===window.__liveDataFrame && d.querySelector("[data-test-id=json-input]").value===' + JSON.stringify(jsonInput) + ';'), true);
    await en.click('English');
    await en.wait(en.insideExpression(dataFrame, 'return d?.documentElement.lang==="en";'));
    assert.equal(await zh.evaluate('document.documentElement.lang'), 'zh-CN');
    check('real_core_two_browser_contexts_and_it_input_preserved');
    await zh.click('工具箱');
    const convertFrame = '#tool-convert iframe';
    await zh.wait(zh.insideExpression(convertFrame, 'return !!d?.querySelector("#job_id") && !!d.querySelector("#notice");'));
    const job = await zh.inside(convertFrame, 'return d.querySelector("#job_id").value;');
    await zh.inside(convertFrame, 'const bytes=Uint8Array.from(atob(' + JSON.stringify(png().toString('base64')) + '),c=>c.charCodeAt(0));const transfer=new w.DataTransfer();transfer.items.add(new w.File([bytes],"真实保存图片.png",{type:"image/png"}));const input=d.querySelector("input[type=file]");input.files=transfer.files;input.dispatchEvent(new w.Event("change",{bubbles:true}));window.__liveConvertFrame=f;');
    await zh.wait(zh.insideExpression(convertFrame, 'return !!d?.querySelector("#file-list button");'));
    await zh.inside(convertFrame, 'd.querySelector(".target[data-target=jpeg]").click();');
    await zh.click('English');
    await zh.wait(zh.insideExpression(convertFrame, 'return d?.documentElement.lang==="en";'));
    assert.equal(await zh.inside(convertFrame, 'return f===window.__liveConvertFrame && d.querySelector("#job_id").value===' + JSON.stringify(job) + ' && d.querySelector("select[name=convert_to]").value==="jpeg,imagemagick";'), true);
    assert.equal(await en.evaluate('document.documentElement.lang'), 'en');
    await zh.inside(convertFrame, 'd.querySelector("input[type=submit]").click();');
    await zh.wait(zh.insideExpression(convertFrame, 'return d?.querySelector("[data-complete]")?.dataset.complete==="true" && !!d.querySelector("[data-save-file]");'));
    const savedFileId = await zh.inside(convertFrame, 'return Number(d.querySelector("[data-save-file]").dataset.saveFile);');
    const beforeSave = await call('browser_before_save_drive_list', '/api/drive/files?scope=personal&path=downloads', { client: b });
    const previousPaths = new Set(beforeSave.value.items.map((file) => file.rel_path));
    assert.equal(await zh.inside(convertFrame, 'return f===window.__liveConvertFrame;'), true, 'Result navigation keeps the outer iframe');
    await zh.inside(convertFrame, 'd.querySelector("[data-save-file]").click();');
    await zh.wait(zh.insideExpression(convertFrame, 'return d.querySelector("#result-notice")?.textContent===' + JSON.stringify(catalog['drive.quota_exceeded'].en) + ';'));
    await zh.click('中文');
    await zh.wait(zh.insideExpression(convertFrame, 'return d.querySelector("#result-notice")?.textContent===' + JSON.stringify(catalog['drive.quota_exceeded']['zh-CN']) + ';'));
    assert.equal(await en.evaluate('document.documentElement.lang'), 'en');
    await call('browser_raise_isolated_quota', '/api/admin/users/' + b.user.id, { client: a, method: 'PATCH', data: { quota_gb: 2 } });
    await zh.inside(convertFrame, 'd.querySelector("[data-save-file]").click();');
    await zh.wait(zh.insideExpression(convertFrame, 'return d.querySelector("[data-save-file]")?.textContent==="已保存" && d.querySelector("#result-notice").textContent==="";'));
    await zh.click('English');
    await zh.wait(zh.insideExpression(convertFrame, 'return d.querySelector("[data-save-file]")?.textContent==="Saved";'));
    const metadata = await call('browser_saved_file_meta', '/toolbox/convert/api/jobs/' + job + '/files/' + savedFileId, { client: b });
    const list = await call('browser_real_drive_list', '/api/drive/files?scope=personal&path=downloads', { client: b });
    const newlySavedFiles = list.value.items.filter((file) => !previousPaths.has(file.rel_path));
    assert.equal(newlySavedFiles.length, 1, 'A browser save must create one new Drive entry');
    const savedFile = newlySavedFiles[0];
    assert.ok(savedFile, 'A browser save must publish into the actual Drive');
    const downloaded = await call('browser_real_drive_download', '/api/drive/download?scope=personal&path=' + encodeURIComponent(savedFile.rel_path), { client: b });
    const original = await call('browser_actual_worker_download', '/toolbox/convert/api/jobs/' + job + '/files/' + savedFileId + '/download', { client: b });
    assert.equal(sha(downloaded.bytes), sha(original.bytes));
    check('real_browser_core_worker_drive_quota_save_and_download_hash', { job: Number(job), file: savedFileId, bytes: downloaded.bytes.length, sha256: sha(downloaded.bytes) });
    await zh.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.equal(await zh.evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
    const filenameLayout = await zh.inside(convertFrame, 'const cell=d.querySelector("tbody tr td.result-name");await d.fonts.load(\'400 13px "Noto Sans SC"\',cell.textContent);await d.fonts.ready;const range=d.createRange();range.selectNodeContents(cell);return {text:cell.textContent,width:cell.clientWidth,height:cell.clientHeight,fonts:d.fonts.status,whiteSpace:w.getComputedStyle(cell).whiteSpace,rects:[...range.getClientRects()].map(r=>({w:r.width,h:r.height}))};');
    check('real_mobile_filename_layout_after_local_fonts', filenameLayout);
    const statusLayout = await zh.inside(convertFrame, 'await new Promise(resolve=>w.requestAnimationFrame(()=>w.requestAnimationFrame(resolve)));const status=d.querySelector("tbody tr td:nth-child(2) [data-i18n]");const range=d.createRange();range.selectNodeContents(status);return {text:status.textContent,lines:range.getClientRects().length,width:d.documentElement.scrollWidth,frame:f.clientWidth};');
    assert.equal(statusLayout.text, 'Completed');
    assert.equal(statusLayout.lines, 1, 'A single-word status must not split across lines');
    assert.ok(statusLayout.width <= statusLayout.frame + 1, 'The real conversion result must fit its iframe');
    check('real_mobile_result_status_no_broken_word_or_overflow', statusLayout);
    await zh.screenshot('real-core-convert-save-en-mobile.png');
    await en.screenshot('real-core-it-en-desktop.png');
    const anonymous = await open(null, 'en', '/s/' + share.value.token);
    await anonymous.wait('document.body.innerText.includes("Shared file") && document.body.innerText.includes(' + JSON.stringify(sharedFile.filename) + ')');
    await anonymous.click('中文');
    await anonymous.wait('document.body.innerText.includes("文件分享")');
    assert.equal(await en.evaluate('document.documentElement.lang'), 'en');
    check('real_core_public_share_without_session_and_context_locale_isolation');
    await anonymous.send('Page.navigate', { url: base + '/s/does-not-exist' });
    await anonymous.wait('document.body.innerText.includes(' + JSON.stringify(catalog['share.missing']['zh-CN']) + ')');
    await anonymous.click('English');
    await anonymous.wait('document.body.innerText.includes(' + JSON.stringify(catalog['share.missing'].en) + ')');
    assert.deepEqual(exceptions, []); assert.deepEqual(external, []);
    report.browser = { independent_contexts: 3, actual_core_drive_workers: true, no_mocked_api: true, public_share: true, quota_error_retranslated: true, actual_save_verified_by_hash: true, iframe_identity_preserved: true, exceptions, external };
  } finally {
    const exited = chrome && chrome.exitCode === null ? once(chrome, 'exit') : Promise.resolve();
    if (control) { await control.send('Browser.close').catch(() => {}); control.close(); }
    for (const page of pages) page.close();
    if (chrome && chrome.exitCode === null) chrome.kill();
    await Promise.race([exited, pause(5000)]);
  }
}

try {
  if (process.argv[2] === 'api') await api();
  else if (process.argv[2].startsWith('quota')) {
    const a = await login(process.env.I18N_TEST_OWNER, 'en');
    const b = await login(process.env.I18N_TEST_FRIEND, 'zh-CN');
    await quota(a, b, await newConversion(b));
  }
  else if (process.argv[2].startsWith('browser')) await browser();
  else throw new Error('Unknown isolated test mode');
  report.ok = true;
} catch (error) {
  report.error = error.name + ': ' + error.message;
  console.error(error.stack);
} finally {
  for (const client of clients) {
    try { await call('logout_' + client.locale, '/api/auth/logout', { client, method: 'POST' }); } catch { report.logout_incomplete = true; report.ok = false; }
    client.token = undefined;
  }
  await writeFile(path.join(root, 'reports', 'live-' + process.argv[2] + '.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ ok: report.ok, mode: report.mode, checks: report.checks.length, error: report.error, report: '/workspace/test-output/reports/live-' + report.mode + '.json' }));
}
process.exitCode = report.ok ? 0 : 1;
