import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
const evidence="/evidence";
await mkdir(evidence,{recursive:true});
const saves=[]; const urls=[]; const errors=[];
const worker=process.env.WORKER_URL || "http://open-service-convertx-browser-worker:3000";
const proxy=createServer(async(req,res)=>{
  try {
    const chunks=[]; for await(const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks);
    if(req.url==="/api/toolbox/convert/save") {
      const value=JSON.parse(body.toString()); assert.equal(typeof value.job_id,"number"); assert.equal(typeof value.file_id,"number"); saves.push(value);
      res.writeHead(200,{"Content-Type":"application/json"});res.end('{"success":true}');return;
    }
    const upstream=await fetch(worker+req.url,{method:req.method,headers:{"x-open-service-user-id":"701","x-open-service-storage-dir":"browser-user",...(req.headers["content-type"]?{"content-type":req.headers["content-type"]}:{}),...(req.headers.accept?{accept:req.headers.accept}:{})},...(body.length?{body}:{}),redirect:"manual"});
    const headers=Object.fromEntries(upstream.headers); delete headers["transfer-encoding"]; delete headers["content-encoding"];
    res.writeHead(upstream.status,headers); res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch(error) {res.writeHead(500);res.end(String(error));}
});
proxy.listen(0,"127.0.0.1"); await once(proxy,"listening");
const origin="http://127.0.0.1:"+proxy.address().port;
const profile=evidence+"/chrome-profile-"+Date.now();
const chrome=spawn("/usr/bin/chromium",["--headless","--no-sandbox","--disable-dev-shm-usage","--remote-debugging-port=0","--user-data-dir="+profile,"about:blank"],{stdio:["ignore","ignore","ignore"]});
let socket; const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
try {
  let port;
  for(let i=0;i<100;i++){try{port=Number((await readFile(profile+"/DevToolsActivePort","utf8")).split("\n")[0]);break;}catch{await pause(100);}}
  assert.ok(port,"Chromium did not start");
  const target=(await (await fetch("http://127.0.0.1:"+port+"/json/list")).json())[0];
  socket=new WebSocket(target.webSocketDebuggerUrl);await once(socket,"open");
  let seq=0;const pending=new Map();
  socket.addEventListener("message",({data})=>{const message=JSON.parse(data);if(message.id){const item=pending.get(message.id);pending.delete(message.id);if(message.error)item.reject(new Error(message.error.message));else item.resolve(message.result);}else if(message.method==="Network.requestWillBeSent")urls.push(message.params.request.url);else if(message.method==="Runtime.exceptionThrown")errors.push(message.params.exceptionDetails.text);});
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
  const evaluate=async(expression)=>(await send("Runtime.evaluate",{expression,returnByValue:true})).result.value;
  const waitFor=async(expression)=>{for(let i=0;i<300;i++){if(await evaluate(expression))return;await pause(100);}throw new Error("Timed out: "+expression+" "+await evaluate("JSON.stringify({path:location.pathname,text:document.body.innerText})"));};
  const click=async(selector)=>{const doc=await send("DOM.getDocument");const selected=await send("DOM.querySelector",{nodeId:doc.root.nodeId,selector});await send("DOM.scrollIntoViewIfNeeded",{nodeId:selected.nodeId});const rect=await evaluate("(()=>{const r=document.querySelector("+JSON.stringify(selector)+").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");await send("Input.dispatchMouseEvent",{type:"mousePressed",...rect,button:"left",clickCount:1});await send("Input.dispatchMouseEvent",{type:"mouseReleased",...rect,button:"left",clickCount:1});};
  await send("Network.enable");await send("Runtime.enable");await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride",{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await send("Page.navigate",{url:origin+"/toolbox/convert/"});
  await waitFor("!!document.querySelector('#job_id')");
  const firstJob=await evaluate("document.querySelector('#job_id').value");
  await waitFor("getComputedStyle(document.body).fontFamily.includes('Google Sans')");
  assert.match(await evaluate("getComputedStyle(document.body).fontFamily"),/Google Sans/);
  await send("DOM.getDocument");
  const doc=await send("DOM.getDocument");
  const input=await send("DOM.querySelector",{nodeId:doc.root.nodeId,selector:"input[type=file]"});
  await send("DOM.setFileInputFiles",{nodeId:input.nodeId,files:["/fixtures/图片.png"]});
  await waitFor("!!document.querySelector('#file-list button')");
  await click("input[type=search]");
  await waitFor("!!document.querySelector('.target[data-target=webp]') && !document.querySelector('.convert_to_popup').classList.contains('hidden')");
  await click(".target[data-target=webp]");
  await waitFor("!document.querySelector('input[type=submit]').disabled");
  assert.equal(await evaluate("document.querySelector('.conversion-options').hidden"),false);
  await click("input[type=submit]");
  await waitFor("location.pathname.includes('/results/') && document.querySelector('[data-complete]')?.dataset.complete==='true'");
  await click("[data-save-file]");
  await waitFor("document.querySelector('[data-save-file]')?.textContent==='已保存'");
  assert.equal(saves.length,1);assert.equal(String(saves[0].job_id),firstJob);
  const download=await evaluate("document.querySelector('a[download]').getAttribute('href')");
  assert.match(download,/\/api\/jobs\/\d+\/files\/\d+\/download$/);
  const artifact=await fetch(origin+download);assert.equal(artifact.status,200);assert.ok((await artifact.arrayBuffer()).byteLength>0);
  await writeFile(evidence+"/desktop-result.png",Buffer.from((await send("Page.captureScreenshot",{format:"png",captureBeyondViewport:false})).data,"base64"));
  await send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await send("Page.navigate",{url:origin+"/toolbox/convert/"});await waitFor("!!document.querySelector('#job_id')");
  assert.notEqual(await evaluate("document.querySelector('#job_id').value"),firstJob);
  await waitFor("document.fonts.status==='loaded'");
  assert.ok(await evaluate("document.documentElement.scrollWidth<=innerWidth+2"),"mobile layout overflows");
  await writeFile(evidence+"/mobile-upload.png",Buffer.from((await send("Page.captureScreenshot",{format:"png",captureBeyondViewport:false})).data,"base64"));
  assert.deepEqual(errors,[]);
  assert.ok(!urls.some(url=>/^https?:/.test(url)&&!url.startsWith(origin)),"browser requested an external asset");
  const report={success:true,checks:["native upload","format search/selection","task options","conversion and polling","ID download","save request contract","different page job IDs","local fonts","mobile no overflow","no external assets","no JS errors"],saveRequests:saves,requests:urls.filter(url=>url.startsWith(origin)).map(url=>url.slice(origin.length))};
  await writeFile(evidence+"/browser-report.json",JSON.stringify(report,null,2));console.log(JSON.stringify(report));
} finally {socket?.close();chrome.kill("SIGTERM");proxy.close();}
