// Run in the Docker tools image against isolated candidate workers.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const reports = process.env.REPORT_DIR || '/reports';
const convert = process.env.CONVERTX_URL || 'http://convertx-i18n:3000';
const data = process.env.IT_TOOLS_URL || 'http://it-tools-i18n:8080';
const results = [], exceptions = [], externalRequests = [], saveRequests = [];
let slowSave;
let saveBehavior = 'success';
let holdChinese = false, releaseChinese;
const proxy = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://fixture');
    if (holdChinese && /\/assets\/virtual_intlify-i18n-0-[^/]+\.js$/.test(url.pathname)) {
      await new Promise(resolve => { releaseChinese = resolve; setTimeout(resolve, 10000); });
    }
    if (url.pathname === '/fixture') {
      const app = url.searchParams.get('app') === 'convert' ? '/toolbox/convert/' : `/toolbox/data/${url.searchParams.get('tool') || 'json-prettify'}`;
      const locale = url.searchParams.get('locale') === 'en' ? 'en' : 'zh-CN';
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}iframe{border:0;width:100%;height:calc(100vh - 70px);display:block}nav{height:70px}</style></head><body><nav><button id="zh">中文</button><button id="en">English</button></nav><script>window.loads=0;window.chooseLocale=(locale)=>{document.cookie='os_locale='+locale+'; Path=/; SameSite=Lax';localStorage.setItem('open-service:locale',locale);window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale}}));};chooseLocale('${locale}');document.querySelector('#zh').onclick=()=>chooseLocale('zh-CN');document.querySelector('#en').onclick=()=>chooseLocale('en');</script><iframe id="tool" onload="window.loads++" src="${app}"></iframe></body></html>`);
      return;
    }
    if (url.pathname === '/fixture-video' || url.pathname === '/fixture-image') {
      const video = url.pathname === '/fixture-video';
      const bytes = await readFile(video ? '/fixtures/switch-video.mp4' : '/fixtures/switch-image.png');
      res.writeHead(200, {'Content-Type':video ? 'video/mp4' : 'image/png','Content-Length':bytes.length}); res.end(bytes); return;
    }
    if (url.pathname === '/api/toolbox/convert/save') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      saveRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (saveBehavior === 'invalid-json') { res.writeHead(200, {'Content-Type':'application/json'}); res.end('{invalid'); return; }
      if (saveBehavior === 'quota') { res.writeHead(413, {'Content-Type':'application/json'}); res.end(JSON.stringify({code:'drive.quota_exceeded',params:{},error:'Your drive is full, including space reserved for unfinished uploads'})); return; }
      await new Promise(resolve => { slowSave = resolve; setTimeout(resolve, 2500); });
      slowSave = undefined;
      res.writeHead(200, {'Content-Type':'application/json'}); res.end('{"success":true}'); return;
    }
    const upstream = url.pathname.startsWith('/toolbox/convert') ? convert : data;
    const headers = {...req.headers, host:new URL(upstream).host};
    delete headers.cookie;
    if (upstream === convert) {
      headers['x-open-service-user-id'] = '811'; headers['x-open-service-storage-dir'] = 'i18n-browser';
      headers['x-open-service-locale'] = /(?:^|;\s*)os_locale=en(?:;|$)/.test(req.headers.cookie || '') ? 'en' : 'zh-CN';
    }
    const forwarded = request(new URL(req.url, upstream), {method:req.method,headers}, response => { res.writeHead(response.statusCode,response.headers); response.pipe(res); });
    forwarded.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); }); req.pipe(forwarded);
  } catch (error) { if (!res.headersSent) res.writeHead(500); res.end(String(error)); }
});
proxy.listen(0,'127.0.0.1'); await once(proxy,'listening');
const origin = `http://127.0.0.1:${proxy.address().port}`;
await mkdir(reports,{recursive:true});
const profile = await mkdtemp(path.join(reports,'chrome-'));
const chrome = spawn('/usr/bin/chromium',['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking','--no-first-run','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:['ignore','ignore','pipe']});
let socket;
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
try {
  let port;
  for (let i=0;i<150;i++) { try { port = Number((await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]); break; } catch { await pause(100); } }
  assert.ok(port,'Chromium did not start');
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())[0];
  socket = new WebSocket(target.webSocketDebuggerUrl); await once(socket,'open');
  let id=0; const pending=new Map();
  socket.addEventListener('message',({data}) => {
    const message=JSON.parse(data);
    if (message.id) { const promise=pending.get(message.id); if (!promise) return; pending.delete(message.id); message.error ? promise.reject(new Error(JSON.stringify(message.error))) : promise.resolve(message.result); }
    if (message.method==='Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
    if (message.method==='Fetch.requestPaused') { const {requestId,request:{url}}=message.params; const allowed=url.startsWith(origin)||/^(data|blob):/.test(url); if (!allowed) externalRequests.push(url); void send(allowed?'Fetch.continueRequest':'Fetch.failRequest',allowed?{requestId}:{requestId,errorReason:'InternetDisconnected'}).catch(()=>{}); }
  });
  function send(method,params={}) { const next=++id; const promise=new Promise((resolve,reject)=>pending.set(next,{resolve,reject})); socket.send(JSON.stringify({id:next,method,params})); return promise; }
  async function evaluate(expression) { const result=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true}); if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails)); return result.result.value; }
  const inside = body => `(async()=>{const f=document.querySelector('#tool');const w=f?.contentWindow;const d=f?.contentDocument;${body}})()`;
  async function waitFor(expression,timeout=25000) { const start=Date.now(); while(Date.now()-start<timeout) { try { if(await evaluate(expression)) return; } catch { /* New document is loading. */ } await pause(80); } throw new Error(`Timed out: ${expression}\n${await evaluate(inside('return d?.body?.innerText.slice(0,2500);'))}`); }
  async function setValue(selector,value) { await evaluate(inside(`const el=d.querySelector(${JSON.stringify(selector)});el.value=${JSON.stringify(value)};el.dispatchEvent(new w.Event('input',{bubbles:true}));el.dispatchEvent(new w.Event('change',{bubbles:true}));`)); }
  async function locale(value) { await evaluate(`chooseLocale(${JSON.stringify(value)})`); await waitFor(inside(`return d?.documentElement.lang===${JSON.stringify(value)};`)); assert.equal(await evaluate('window.loads'),1,'Language switch reloaded the iframe'); }
  async function navigate(tool,app='data',language='zh-CN') { await send('Page.navigate',{url:`${origin}/fixture?app=${app}&tool=${tool}&locale=${language}`}); await waitFor(inside('return !!d?.body && !!d.querySelector(".tool-heading, #job_id");')); await waitFor('window.loads===1'); }
  async function screenshot(name) { const result=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false}); await writeFile(path.join(reports,name),Buffer.from(result.data,'base64')); }
  async function check(name,fn) { const start=Date.now(); await fn(); results.push({name,passed:true,durationMs:Date.now()-start}); console.log(`PASS ${name}`); }
  await Promise.all(['Page.enable','Runtime.enable','Network.enable'].map(method=>send(method)));
  await send('Fetch.enable',{patterns:[{urlPattern:'*'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await check('A locale switch during the first Chinese module request is retained', async()=>{
    holdChinese = true;
    await send('Page.navigate',{url:`${origin}/fixture?app=data&tool=json-prettify&locale=zh-CN`});
    const deadline=Date.now()+10000;
    while (!releaseChinese && Date.now()<deadline) await pause(50);
    assert.equal(typeof releaseChinese,'function','The Chinese locale chunk was not intercepted');
    await evaluate("chooseLocale('en')");
    holdChinese=false; releaseChinese();
    await waitFor(inside('return !!d?.querySelector("[data-test-id=json-input]") && d.documentElement.lang==="en";'));
    assert.equal(await evaluate('window.loads'),1);
  });
  await check('JSON input, invalid feedback and expanded options survive both locale switches', async()=>{
    await navigate('json-prettify');
    await waitFor(inside('return !!d.querySelector("[data-test-id=json-input]");'));
    await setValue('[data-test-id=json-input]','{"中文":"language stays user content","n":13}');
    await evaluate(inside('d.querySelector("details").open=true;'));
    await locale('en');
    assert.equal(await evaluate(inside('return d.querySelector("summary").textContent.trim();')),'Format options');
    assert.equal(await evaluate(inside('return [...d.querySelectorAll("button")].some(button=>button.textContent.trim()==="Download");')),true,'Download action must follow the current locale');
    assert.equal(await evaluate(inside('return d.querySelector("[data-test-id=json-input]").value;')),'{"中文":"language stays user content","n":13}');
    assert.equal(await evaluate(inside('return d.querySelector("details").open;')),true);
    await evaluate(inside('d.querySelectorAll("[role=switch]")[3].click();'));
    await setValue('[data-test-id=json-input]','not = valid : json');
    await waitFor(inside('return d.querySelector(".n-form-item-feedback")?.textContent.includes("not valid");'));
    await locale('zh-CN');
    await waitFor(inside('return /无效|有效|非法/.test(d.querySelector(".n-form-item-feedback")?.textContent||"");'));
    assert.equal(await evaluate(inside('return d.querySelector("[data-test-id=json-input]").value;')),'not = valid : json');
    await screenshot('json-zh.png');
  });
  await check('JWT payload, secret and signature stay unchanged while labels switch', async()=>{
    await navigate('jwt-generator'); await waitFor(inside('return !!d.querySelector("[data-test-id=jwt-secret]");'));
    const payload='{"sub":"custom-i18n","中文":"原文"}', secret='keep-this-secret-local-256bit-test';
    await setValue('[data-test-id=jwt-payload]',payload); await setValue('[data-test-id=jwt-secret]',secret);
    await waitFor(inside('return (d.querySelector("[data-test-id=jwt-generated-token]")?.value||d.querySelector("[data-test-id=jwt-generated-token]")?.textContent||"").includes(".");'));
    const token=await evaluate(inside('const el=d.querySelector("[data-test-id=jwt-generated-token]");return el.value||el.textContent;'));
    await locale('en'); await waitFor(inside('return /JWT generator/i.test(d.querySelector("h1").textContent);'));
    assert.equal(await evaluate(inside('return d.querySelector("[data-test-id=jwt-payload]").value;')),payload);
    assert.equal(await evaluate(inside('return d.querySelector("[data-test-id=jwt-secret]").value;')),secret);
    assert.equal(await evaluate(inside('const el=d.querySelector("[data-test-id=jwt-generated-token]");return el.value||el.textContent;')),token);
    await locale('zh-CN'); assert.equal(await evaluate(inside('return d.querySelector("[data-test-id=jwt-secret]").value;')),secret);
    assert.equal(await evaluate(inside('return Object.entries(w.localStorage).some(([key,value])=>value.includes("custom-i18n")||value.includes("keep-this-secret"));')),false);
  });
  await check('JWT failed verification retranslates without changing the key or token',async()=>{
    await navigate('jwt-parser'); await waitFor(inside('return !!d.querySelector("[data-test-id=jwt-verification-key]");'));
    await setValue('[data-test-id=jwt-verification-key]','wrong-i18n-key');
    await waitFor(inside('return !!d.querySelector("[data-test-id=jwt-invalid]");'));
    await locale('en'); await waitFor(inside('return d.querySelector("[data-test-id=jwt-invalid]")?.textContent.includes("Verification failed");'));
    await locale('zh-CN'); await waitFor(inside('return d.querySelector("[data-test-id=jwt-invalid]")?.textContent.includes("验签失败");'));
    assert.equal(await evaluate(inside('return d.querySelector("[data-test-id=jwt-verification-key]").value;')),'wrong-i18n-key');
  });
  await check('ConvertX upload, selected format and job remain when changing locale',async()=>{
    await navigate('', 'convert');
    const job=await evaluate(inside('w.originalJob=d.querySelector("#job_id").value;return w.originalJob;'));
    await evaluate(inside(`const bytes=await (await w.fetch('/fixture-image')).arrayBuffer();const transfer=new w.DataTransfer();transfer.items.add(new w.File([bytes],'用户图片.png',{type:'image/png'}));const input=d.querySelector('input[type=file]');input.files=transfer.files;input.dispatchEvent(new w.Event('change',{bubbles:true}));`));
    await waitFor(inside('return !!d.querySelector("#file-list button");'));
    await evaluate(inside('d.querySelector(".target[data-target=webp]").click();'));
    await locale('en');
    assert.equal(await evaluate(inside('return d.querySelector("#job_id").value;')),job);
    assert.equal(await evaluate(inside('return d.querySelector("select[name=convert_to]").value;')),'webp,imagemagick');
    assert.equal(await evaluate(inside('return d.querySelector("#file-list button").textContent;')),'Remove');
    assert.equal(await evaluate(inside('return d.querySelector("input[type=submit]").disabled;')),false);
    assert.match(await evaluate(inside('return d.querySelector("#file-list").textContent;')),/用户图片/);
    await evaluate(inside('d.querySelector("input[type=submit]").click();'));
    await waitFor(inside('return d.querySelector("[data-complete]")?.dataset.complete==="true";'));
    assert.equal(await evaluate(inside('return !!d.querySelector("[data-save-file]");')),true,await evaluate(inside('return d.body.innerText;')));
    assert.equal(await evaluate('window.loads'),2,'Conversion should navigate once to its results');
    await evaluate('window.loads=1');
    await locale('zh-CN'); await evaluate(inside('d.querySelector("[data-save-file]").click();'));
    await waitFor(inside('return d.querySelector("[data-save-file]")?.textContent==="保存中…";'));
    await locale('en'); assert.equal(await evaluate(inside('return d.querySelector("[data-save-file]").textContent;')),'Saving…');
    slowSave?.(); await waitFor(inside('return d.querySelector("[data-save-file]")?.textContent==="Saved";'));
    await locale('zh-CN'); assert.equal(await evaluate(inside('return d.querySelector("[data-save-file]").textContent;')),'已保存');
    assert.equal(saveRequests.length,1); assert.equal(String(saveRequests[0].job_id),job);
    const href=await evaluate(inside('return d.querySelector("a[download]").getAttribute("href");'));
    const artifact=await fetch(origin+href); assert.equal(artifact.status,200); assert.ok((await artifact.arrayBuffer()).byteLength>0);
    await screenshot('convertx-results-zh.png');
  });
  await check('A real FFmpeg conversion keeps running through two language switches', async()=>{
    await navigate('', 'convert', 'en');
    const job=await evaluate(inside('return d.querySelector("#job_id").value;'));
    await evaluate(inside(`const bytes=await (await w.fetch('/fixture-video')).arrayBuffer();const transfer=new w.DataTransfer();transfer.items.add(new w.File([bytes],'video-language-switch.mp4',{type:'video/mp4'}));const input=d.querySelector('input[type=file]');input.files=transfer.files;input.dispatchEvent(new w.Event('change',{bubbles:true}));`));
    await waitFor(inside('return !!d.querySelector("#file-list button") && !!d.querySelector(".target[data-target=mp4]");'));
    await evaluate(inside('d.querySelector(".target[data-target=mp4]").click();d.querySelector("input[type=submit]").click();'));
    await waitFor(inside('return w.location.pathname.includes("/results/") && d.querySelector("[data-complete]")?.dataset.complete==="false";'));
    await waitFor(inside(`return (await (await w.fetch('/toolbox/convert/api/jobs/${job}')).json()).status==='in progress';`));
    assert.equal(await evaluate('window.loads'),2); await evaluate('window.loads=1');
    await locale('zh-CN'); await waitFor(inside('return d.querySelector("h1")?.textContent.includes("转换中");'));
    assert.equal(await evaluate(inside('return w.location.pathname.split("/").pop();')),job);
    await locale('en'); await waitFor(inside('return d.querySelector("h1")?.textContent.includes("Converting");'));
    await waitFor(inside('return d.querySelector("[data-complete]")?.dataset.complete==="true";'),120000);
    assert.equal(await evaluate(inside('return !!d.querySelector("a[download]");')),true,await evaluate(inside('return d.body.innerText;')));
    assert.equal(await evaluate('window.loads'),1);
  });
  await check('Save failures keep Core quota semantics and a successful retry clears the old error', async()=>{
    saveBehavior='invalid-json';
    await evaluate(inside('d.querySelector("[data-save-file]").click();'));
    await waitFor(inside('return d.querySelector("#result-notice")?.textContent.includes("Could not save the file");'));
    saveBehavior='quota';
    await evaluate(inside('d.querySelector("[data-save-file]").click();'));
    await waitFor(inside('return d.querySelector("#result-notice")?.textContent.includes("Your drive is full");'));
    await locale('zh-CN'); await waitFor(inside('return d.querySelector("#result-notice")?.textContent.includes("空间不足");'));
    await locale('en'); await waitFor(inside('return d.querySelector("#result-notice")?.textContent.includes("Your drive is full");'));
    saveBehavior='success';
    await evaluate(inside('d.querySelector("[data-save-file]").click();'));
    assert.equal(await evaluate(inside('return d.querySelector("#result-notice").textContent;')),'');
    slowSave?.(); await waitFor(inside('return d.querySelector("[data-save-file]")?.textContent==="Saved";'));
    await locale('zh-CN'); assert.equal(await evaluate(inside('return d.querySelector("#result-notice").textContent;')),'');
  });
  await check('Timestamp and JSON fit a 314px iframe in both languages',async()=>{
    await send('Emulation.setDeviceMetricsOverride',{width:314,height:844,deviceScaleFactor:1,mobile:true});
    for (const tool of ['date-converter','json-prettify']) {
      await navigate(tool); await locale('en'); await pause(150);
      assert.ok(await evaluate(inside('return d.documentElement.scrollWidth<=f.clientWidth+1;')),`${tool} overflows in English`);
      await locale('zh-CN'); assert.ok(await evaluate(inside('return d.documentElement.scrollWidth<=f.clientWidth+1;')),`${tool} overflows in Chinese`);
    }
    await screenshot('mobile-json-zh.png');
  });
  assert.deepEqual(exceptions,[]); assert.deepEqual(externalRequests,[]);
  const report={ok:true,checks:results,saveRequests,exceptions,externalRequests};
  await writeFile(path.join(reports,'report.json'),JSON.stringify(report,null,2)); console.log(JSON.stringify(report));
} catch(error) {
  await writeFile(path.join(reports,'failure.json'),JSON.stringify({ok:false,error:String(error),checks:results,exceptions,externalRequests},null,2)); throw error;
} finally { socket?.close(); chrome.kill('SIGTERM'); proxy.close(); }
