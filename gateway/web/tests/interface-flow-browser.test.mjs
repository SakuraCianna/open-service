import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const project = path.resolve(import.meta.dirname, '../../..');
const web = path.join(project, 'gateway/web');
const browserPath = process.env.CHROME_PATH || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const user = { id: 7, email: 'friend@example.invalid', storage_dir: 'friend', role: 'user', quota_gb: 50 };
const token = 'aBcD'.repeat(16);
const room = { room_code: 'ABC234', title: 'Fixture room', host_email: 'host@example.invalid', video_source_type: 'drive', video_scope: 'personal', video_path_or_url: 'downloads/movie.mp4', stream_url: '/media-held.mp4', is_playing: false, current_time_sec: 4, playback_rate: 1, updated_at: Math.floor(Date.now()/1000), members: ['host@example.invalid', user.email, 'viewer@example.invalid'], recent_chats: [] };

async function connect(url) {
  const socket = new WebSocket(url); await once(socket, 'open');
  let next = 0; const pending = new Map(); const listeners = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const call = pending.get(message.id); pending.delete(message.id);
      if (message.error) call?.reject(new Error(message.error.message)); else call?.resolve(message.result);
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  socket.addEventListener('close', () => { for (const call of pending.values()) call.reject(new Error('Browser connection closed')); pending.clear(); });
  return {
    send(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); }); },
    on(method, handler) { listeners.set(method, [...(listeners.get(method) || []), handler]); },
    close() { socket.close(); },
  };
}

test('watch invitations, real sync UI states and downloader handoffs work in Chromium', { timeout: 180000 }, async (t) => {
  assert.ok(browserPath, 'A real Chromium browser is required');
  assert.equal(await realpath(project), project);
  let runtime = project;
  for (const segment of ['target', 'frontend-tests']) {
    runtime = path.join(runtime, segment);
    try { const meta = await lstat(runtime); assert.ok(meta.isDirectory() && !meta.isSymbolicLink()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await mkdir(runtime); }
    assert.equal(await realpath(runtime), runtime);
  }
  const profile = await mkdtemp(path.join(runtime, 'interface-flow-'));
  const previousEnv = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map((key) => [key, process.env[key]]));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = profile;
  const entry = path.join(web, '__interface_fixture__.tsx');
  const source = `import React,{useState} from 'react';import{createRoot}from'react-dom/client';import{WatchPartyView}from'/src/components/WatchPartyView';import{DownloaderView}from'/src/components/DownloaderView';import{displayMessage}from'/src/i18n';import'/src/index.css';
    const user=${JSON.stringify(user)};window.__actions=[];window.__notices=[];
    function Fixture(){const[view,setView]=useState('watch');const[preset,setPreset]=useState(null);const[initialCode,setInitialCode]=useState(null);window.__view=setView;window.__preset=setPreset;window.__initialCode=setInitialCode;const notify=(type,text)=>window.__notices.push({type,text:displayMessage(text)});return <main>{view==='watch'?<WatchPartyView user={user} notify={notify} preselectedVideo={preset} initialRoomCode={initialCode}/>:<DownloaderView userEmail={user.email} notify={notify} onOpenDriveFolder={path=>window.__actions.push({kind:'folder',path})} onWatchVideo={path=>window.__actions.push({kind:'watch',path})} onUseUVR={path=>window.__actions.push({kind:'uvr',path})}/>}</main>};createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);`;
  const server = await createServer({ configFile: false, root: web, plugins: [react(), tailwindcss(), {
    name: 'isolated-interface-fixture',
    resolveId(id) { if (id === '/__interface_fixture__.tsx') return entry; },
    load(id) { if (id === entry) return source; },
    configureServer(vite) { vite.middlewares.use(async (request, response, next) => {
      if (request.url?.split('?')[0] !== '/__interface-flow') return next();
      response.setHeader('Content-Type', 'text/html');
      response.end(await vite.transformIndexHtml('/__interface-flow', '<!doctype html><html><body><div id="root"></div><script type="module" src="/__interface_fixture__.tsx"></script></body></html>'));
    }); },
  }], cacheDir: path.join(profile, 'vite-cache'), server: { host: '127.0.0.1', port: 0, open: false, hmr: false, watch: null } });
  let browser; let browserCdp; let page;
  const calls = []; const errors = []; const external = [];
  let authorized = false; let holdTasks = false; let heldTasks = null; let holdPersonal = false; const heldPersonal = [];
  const tasks = [
    ['wav', user.email, 'wav_applio', 'completed', 'applio/audios/song(1).wav'],
    ['video', user.email, 'mp4_best', 'completed', 'downloads/movie(2).mp4'],
    ['mp3', user.email, 'mp3_320k', 'completed', 'downloads/song.mp3'],
    ['foreign-wav', 'other@example.invalid', 'wav_applio', 'completed', 'applio/audios/private.wav'],
    ['foreign-video', 'other@example.invalid', 'mp4_best', 'completed', 'downloads/private.mp4'],
    ['running', user.email, 'wav_applio', 'running', null],
    ['error', user.email, 'mp4_best', 'error', null],
    ['unsafe', user.email, 'wav_applio', 'completed', '../outside.wav'],
  ].map(([id,user_email,format_mode,status,output_file])=>({id,user_email,format_mode,status,output_file,url:`https://example.invalid/${id}`,target_folder:format_mode==='wav_applio'?'applio/audios':'downloads',progress_msg:status,created_at:1}));
  try {
    await server.listen(); const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = spawn(browserPath, ['--headless=new','--disable-gpu','--mute-audio','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-breakpad','--disable-crash-reporter','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1',`--user-data-dir=${profile}`,`--disk-cache-dir=${path.join(profile,'cache')}`,`--crash-dumps-dir=${path.join(profile,'crashes')}`,'about:blank'], {windowsHide:true,stdio:['ignore','ignore','pipe'],env:{...process.env,TEMP:profile,TMP:profile,TMPDIR:profile}});
    const endpoint = await new Promise((resolve,reject)=>{let output='';const timer=setTimeout(()=>reject(new Error('Chromium did not start')),15000);browser.once('error',error=>{clearTimeout(timer);reject(error)});browser.stderr.on('data',chunk=>{output+=chunk;const match=output.match(/DevTools listening on (ws:\/\/\S+)/);if(match){clearTimeout(timer);resolve(match[1])}})});
    browserCdp = await connect(endpoint);
    const targets=await(await fetch(new URL(endpoint).origin.replace('ws:','http:')+'/json/list')).json();
    page=await connect(targets.find(target=>target.type==='page').webSocketDebuggerUrl);
    await page.send('Page.enable');await page.send('Runtime.enable');await page.send('Network.enable');
    page.on('Runtime.exceptionThrown',({exceptionDetails})=>errors.push(exceptionDetails.exception?.description||exceptionDetails.text));
    const fulfill=async(requestId,value,status=200)=>{try{await page.send('Fetch.fulfillRequest',{requestId,responseCode:status,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify(value)).toString('base64')})}catch(error){if(!/Invalid InterceptionId|Invalid state|No resource|Browser connection closed/.test(error.message))errors.push(error.message)}};
    page.on('Fetch.requestPaused',event=>{void(async()=>{
      const {requestId,request}=event;const url=new URL(request.url);
      if(url.origin!==origin){external.push(request.url);await page.send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return}
      if(url.pathname.endsWith('-held.mp4'))return;
      if(!url.pathname.startsWith('/api/')){await page.send('Fetch.continueRequest',{requestId});return}
      const body=request.postData?JSON.parse(request.postData):null;calls.push({path:url.pathname,method:request.method,query:Object.fromEntries(url.searchParams),body});
      if(url.pathname==='/api/watch/rooms'&&request.method==='GET')return fulfill(requestId,[]);
      if(url.pathname==='/api/watch/rooms/ABC234/join'){assert.equal(body.invite_token,token);authorized=true;return fulfill(requestId,room)}
      if(url.pathname==='/api/watch/rooms/ABC234')return fulfill(requestId,authorized?room:{error:'Invitation required'},authorized?200:403);
      if(url.pathname==='/api/watch/rooms/DEF567')return fulfill(requestId,{...room,room_code:'DEF567',stream_url:'/other-held.mp4'});
      if(url.pathname==='/api/watch/rooms'&&request.method==='POST')return fulfill(requestId,room);
      if(url.pathname==='/api/drive/files'){
        const currentPath=url.searchParams.get('path')||'';
        const value={scope:url.searchParams.get('scope'),current_path:currentPath,items:[{name:'root.mp4',rel_path:url.searchParams.get('scope')==='public'?'public.mp4':currentPath?currentPath+'/root.mp4':'root.mp4',is_dir:false,size:1,modified_at:1}],used_bytes:1,quota_bytes:1024};
        if(holdPersonal&&value.scope==='personal'){heldPersonal.push({requestId,value});return}return fulfill(requestId,value);
      }
      if(url.pathname==='/api/downloader/tasks'){if(holdTasks){heldTasks=requestId;return}return fulfill(requestId,tasks)}
      throw new Error('Unexpected isolated request '+url.pathname);
    })().catch(error=>errors.push(error.message))});
    await page.send('Fetch.enable',{patterns:[{urlPattern:'*'}]});
    await page.send('Page.addScriptToEvaluateOnNewDocument',{source:`localStorage.setItem('open-service:locale','zh-CN');window.__sockets=[];window.__sent=[];window.__playResolvers=[];window.WebSocket=class{static OPEN=1;readyState=0;constructor(url){this.url=String(url);window.__sockets.push(this)}open(){this.readyState=1;this.onopen?.({})}emit(value){this.onmessage?.({data:JSON.stringify(value)})}send(value){window.__sent.push(JSON.parse(value))}close(){this.readyState=3;this.onclose?.({})}};`});
    const evaluate=async expression=>{const value=await page.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});if(value.exceptionDetails)throw new Error(value.exceptionDetails.exception?.description||value.exceptionDetails.text);return value.result.value};
    const waitFor=async(expression,timeout=15000)=>{const until=Date.now()+timeout;while(Date.now()<until){if(await evaluate(expression))return;await pause(60)}throw new Error('Timed out: '+expression+'\n'+await evaluate('document.body.innerText'))};
    const capture=async(stage)=>{
      assert.equal(await realpath(runtime),runtime);
      for(const width of [1360,390]){
        await page.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const filename=path.join(runtime,`interface-flow-${stage}-${width}.png`);
        try{const meta=await lstat(filename);assert.ok(meta.isFile()&&!meta.isSymbolicLink())}catch(error){if(error.code!=='ENOENT')throw error}
        const metrics=await page.send('Page.getLayoutMetrics');
        const screenshot=await page.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height:Math.ceil(metrics.cssContentSize.height),scale:1}});
        await writeFile(filename,Buffer.from(screenshot.data,'base64'));
      }
      await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1,mobile:false});
    };
    const click=text=>evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find(node=>node.textContent.trim()===${JSON.stringify(text)});if(!button)throw Error('Missing button');button.click()})()`);
    const input=async(selector,value)=>{await evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(value)});node.dispatchEvent(new Event('input',{bubbles:true}))})()`)};
    const socket=`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).at(-1)`;
    const emit=value=>evaluate(`${socket}.emit(${JSON.stringify(value)})`);
    const status=expected=>waitFor(`document.querySelector('[data-testid="watch-sync-status"]')?.dataset.syncState===${JSON.stringify(expected)}`);
    await page.send('Page.navigate',{url:origin+'/__interface-flow'});
    await waitFor(`document.querySelector('[data-testid="watch-join-entry"]')!==null`);
    await capture('join');

    await t.test('a room code uses GET and cannot bypass invitation authorization',async()=>{
      await input('[data-testid="watch-join-entry"]','abc234');await click('加入');
      await waitFor(`window.__notices.some(notice=>notice.text==='Invitation required')`);
      assert.equal(calls.filter(call=>call.path.endsWith('/join')).length,0);
      assert.ok(calls.some(call=>call.path==='/api/watch/rooms/ABC234'&&call.method==='GET'));
    });
    await t.test('a complete link keeps token case and exchanges it only at the local API',async()=>{
      await input('[data-testid="watch-join-entry"]',`https://elsewhere.example.invalid/watch/abc234#invite=${token}`);await click('加入');
      await status('connecting');
      assert.equal(calls.find(call=>call.path.endsWith('/join')).body.invite_token,token);
      assert.deepEqual(external,[]);
    });
    await t.test('avatars show real snapshot members and metadata gates the green state',async()=>{
      await evaluate(`${socket}.open()`);await emit({type:'room_state',action:'initial',sender:'system',room});await status('waiting');
      assert.equal(await evaluate(`document.querySelectorAll('[data-testid="watch-member-avatars"] [data-member-email]').length`),3);
      assert.equal(await evaluate(`document.querySelector('[data-room-host="true"] svg')!==null`),true);
      await evaluate(`(()=>{const video=document.querySelector('video');window.__oldVideo=video;video.__paused=true;Object.defineProperty(video,'readyState',{configurable:true,get:()=>1});Object.defineProperty(video,'paused',{configurable:true,get:()=>video.__paused});video.pause=()=>{video.__paused=true};video.load=()=>{video.__released=true};video.play=()=>{if(window.__rejectPlay)return Promise.reject(new DOMException('User interaction required','NotAllowedError'));video.__paused=false;if(window.__holdPlay)return new Promise(resolve=>window.__playResolvers.push(resolve));return Promise.resolve()};video.dispatchEvent(new Event('loadedmetadata'))})()`);
      await status('ready');
      await capture('room');
    });
    await t.test('autoplay rejection is visible and a user action resumes synchronization',async()=>{
      await evaluate('window.__rejectPlay=true');
      await emit({type:'room_event',action:'play',sender:room.host_email,room:{...room,is_playing:true}});await status('play-required');
      await waitFor(`document.querySelector('[data-testid="watch-remote-action"]')?.textContent.includes('host')`);
      await evaluate('window.__rejectPlay=false');await click('播放视频');await status('ready');
      await click('对齐到我');assert.equal(await evaluate('window.__sent.at(-1).action'),'seek');
    });
    await t.test('disconnect stays red despite a late play promise and unmount releases media',async()=>{
      await evaluate('window.__holdPlay=true;window.__oldVideo.__paused=true');
      await emit({type:'room_state',action:'sync',room:{...room,is_playing:true}});await status('applying');
      await evaluate(`${socket}.close()`);await status('closed');
      await evaluate('window.__playResolvers.splice(0).forEach(resolve=>resolve())');await pause(50);await status('closed');
      await evaluate(`window.__view('downloader')`);await waitFor(`document.querySelector('[data-testid="watch-sync-status"]')===null`);
      assert.equal(await evaluate('window.__oldVideo.paused&&!window.__oldVideo.hasAttribute("src")&&window.__oldVideo.__released'),true);
    });
    await t.test('only own completed outputs offer handoffs and callbacks get actual renamed paths',async()=>{
      await waitFor(`document.body.innerText.includes('song(1).wav')`);
      assert.equal(await evaluate(`[...document.querySelectorAll('button')].filter(node=>node.textContent.trim()==='去分离人声').length`),1);
      assert.equal(await evaluate(`[...document.querySelectorAll('button')].filter(node=>node.textContent.trim()==='建房一起看').length`),1);
      assert.equal(await evaluate(`document.querySelectorAll('button[aria-label="在网盘中打开"]').length`),3);
      await capture('downloads');
      await click('去分离人声');await click('建房一起看');
      await evaluate(`document.querySelector('button[aria-label="在网盘中打开"]').click()`);
      assert.deepEqual(await evaluate('window.__actions'),[{kind:'uvr',path:'applio/audios/song(1).wav'},{kind:'watch',path:'downloads/movie(2).mp4'},{kind:'folder',path:'applio/audios'}]);
    });
    await t.test('a slow listing is allowed to finish across the polling interval',async()=>{
      holdTasks=true;heldTasks=null;const start=calls.filter(call=>call.path==='/api/downloader/tasks').length;
      await click('刷新');const until=Date.now()+15000;while(!heldTasks&&Date.now()<until)await pause(30);assert.ok(heldTasks,'The listing request must reach the isolated API');
      await pause(3400);assert.equal(calls.filter(call=>call.path==='/api/downloader/tasks').length,start+1);
      const requestId=heldTasks;holdTasks=false;await fulfill(requestId,tasks);await waitFor(`document.body.innerText.includes('song(1).wav')`);
    });
    await t.test('late personal candidates cannot override a new preset or public scope',async()=>{
      holdPersonal=true;await evaluate(`window.__view('watch')`);await waitFor(`document.querySelector('[data-testid="watch-join-entry"]')!==null`);
      await evaluate(`window.__preset({scope:'personal',path:'downloads/nested/selected.mp4'})`);
      holdPersonal=false;for(const pending of heldPersonal.splice(0))await fulfill(pending.requestId,pending.value);
      await waitFor(`document.querySelector('[data-testid="watch-create-source"]')?.value==='downloads/nested/selected.mp4'`);
      assert.equal(await evaluate(`(()=>{const node=document.querySelector('[data-testid="watch-create-source"]');return node.tagName!=='SELECT'||node.selectedOptions[0]?.value===node.value})()`),true);
      await evaluate(`document.querySelector('[data-watch-scope="public"]').click()`);
      await waitFor(`document.querySelector('[data-testid="watch-create-source"]')?.value==='public.mp4'`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="watch-create-source"]').value.includes('selected')`),false);
    });
    await t.test('StrictMode initial entry and switching rooms restore the stream after old-effect cleanup',async()=>{
      await evaluate(`window.__view('downloader');window.__initialCode('ABC234')`);
      await waitFor(`document.querySelector('[data-testid="watch-join-entry"]')===null`);
      await evaluate(`window.__view('watch')`);
      await waitFor(`document.querySelector('video')?.getAttribute('src')==='/media-held.mp4'`);
      await evaluate(`window.__switchVideo=document.querySelector('video');window.__initialCode('DEF567')`);
      await waitFor(`document.querySelector('video')?.getAttribute('src')==='/other-held.mp4'`);
      assert.equal(await evaluate(`document.querySelector('video')===window.__switchVideo`),true);
      assert.equal(await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).at(-1).url.endsWith('/DEF567')`),true);
    });
    assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
  } finally {
    page?.close();
    if(browserCdp){await browserCdp.send('Browser.close').catch(()=>{});browserCdp.close()}
    if(browser?.exitCode===null){await Promise.race([once(browser,'exit'),pause(5000)]);if(browser.exitCode===null)browser.kill()}
    await server.close();
    for(const [key,value]of Object.entries(previousEnv)){if(value===undefined)delete process.env[key];else process.env[key]=value}
    const resolved=await realpath(profile);assert.equal(path.dirname(resolved),runtime);assert.ok(path.basename(resolved).startsWith('interface-flow-'));
    await rm(resolved,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
