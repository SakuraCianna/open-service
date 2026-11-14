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
const room = { room_code: 'ABC234', title: 'Fixture room', host_email: 'host@example.invalid', video_source_type: 'drive', video_scope: 'personal', video_path_or_url: 'downloads/movie.mp4', stream_url: '/media-held.mp4', is_playing: false, current_time_sec: 4, playback_rate: 1, updated_at: Math.floor(Date.now()/1000), members: ['host@example.invalid', user.email, 'viewer@example.invalid'], recent_chats: [],host_only:false,media_revision:1,subtitle_path:null,subtitle_url:null };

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
  const source = `import React,{useState} from 'react';import{createRoot}from'react-dom/client';import{WatchPartyView}from'/src/components/WatchPartyView';import{DownloaderView}from'/src/components/DownloaderView';import{useDownloadTasks}from'/src/hooks/useDownloadTasks';import{displayMessage}from'/src/i18n';import'/src/index.css';
    const user=${JSON.stringify(user)};window.__actions=[];window.__notices=[];
    function Fixture(){const[view,setView]=useState('watch');const[preset,setPreset]=useState(null);const[initialCode,setInitialCode]=useState(null);window.__view=setView;window.__preset=setPreset;window.__initialCode=setInitialCode;const notify=(type,text)=>window.__notices.push({type,text:displayMessage(text)});const controller=useDownloadTasks({accountKey:user.email,userEmail:user.email,notify});return <main>{view==='watch'?<WatchPartyView user={user} notify={notify} preselectedVideo={preset} initialRoomCode={initialCode}/>:<DownloaderView userEmail={user.email} controller={controller} onOpenDriveFolder={path=>window.__actions.push({kind:'folder',path})} onWatchVideo={path=>window.__actions.push({kind:'watch',path})} onUseUVR={path=>window.__actions.push({kind:'uvr',path})}/>}</main>};createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);`;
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
  let currentRoom={...room};let preflightStatuses=[];let subtitleNonce=0;let holdSubtitleList=false;const heldSubtitleLists=[];let subtitleStreamFailure=false;
  let holdSubtitleStream=false;const heldSubtitleStreams=[];let holdCreate=false;let heldCreate=null;let holdRoomGet=false;const heldRoomGets=[];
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
    const fulfillSubtitle=requestId=>page.send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'text/vtt'}],body:Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nFixture subtitles\n').toString('base64')});
    page.on('Fetch.requestPaused',event=>{void(async()=>{
      const {requestId,request}=event;const url=new URL(request.url);
      if(url.origin!==origin){external.push(request.url);await page.send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return}
      if(url.pathname.endsWith('-held.mp4'))return;
      if(!url.pathname.startsWith('/api/')){await page.send('Fetch.continueRequest',{requestId});return}
      const body=request.postData?JSON.parse(request.postData):null;calls.push({path:url.pathname,method:request.method,query:Object.fromEntries(url.searchParams),body});
      if(url.pathname==='/api/watch/rooms'&&request.method==='GET')return fulfill(requestId,[]);
      if(url.pathname==='/api/watch/rooms/ABC234/join'){assert.equal(body.invite_token,token);authorized=true;return fulfill(requestId,currentRoom)}
      if(url.pathname==='/api/watch/rooms/ABC234'){
        if(holdRoomGet){heldRoomGets.push(requestId);return}
        const status=preflightStatuses.shift();
        if(status===0)return page.send('Fetch.failRequest',{requestId,errorReason:'InternetDisconnected'});
        if(status)return fulfill(requestId,{code:status===401?'auth.required':'request.forbidden',params:{},error:'Fixture permission failure'},status);
        return fulfill(requestId,authorized?currentRoom:{error:'Invitation required'},authorized?200:403);
      }
      if(url.pathname==='/api/watch/rooms/DEF567')return fulfill(requestId,{...room,room_code:'DEF567',stream_url:'/other-held.mp4'});
      if(url.pathname==='/api/watch/rooms'&&request.method==='POST'){if(holdCreate){heldCreate=requestId;return}return fulfill(requestId,room)}
      if(url.pathname.endsWith('/settings')){
        assert.equal(request.method,'PATCH');assert.deepEqual(Object.keys(body),['host_only']);
        currentRoom={...currentRoom,host_only:body.host_only};await fulfill(requestId,currentRoom);
        await page.send('Runtime.evaluate',{expression:`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).at(-1).emit(${JSON.stringify({type:'room_event',action:'settings',sender:user.email,room:currentRoom})})`});return;
      }
      if(url.pathname.endsWith('/subtitles')){
        if(request.method==='GET'){
          const value={media_revision:currentRoom.media_revision,items:[{name:currentRoom.media_revision===1?'movie.en.srt':currentRoom.media_revision===2?'older.srt':'newer.vtt',rel_path:currentRoom.media_revision===1?'downloads/movie.en.srt':currentRoom.media_revision===2?'downloads/older.srt':'downloads/newer.vtt'}]};
          if(holdSubtitleList){heldSubtitleLists.push({requestId,value});return}return fulfill(requestId,value);
        }
        assert.equal(request.method,'PUT');assert.deepEqual(Object.keys(body).sort(),['media_revision','path']);
        if(body.media_revision!==currentRoom.media_revision)return fulfill(requestId,{error:'Video changed'},409);
        currentRoom={...currentRoom,subtitle_path:body.path,subtitle_url:body.path?`/api/watch/rooms/ABC234/subtitle?revision=${currentRoom.media_revision}&change=${++subtitleNonce}`:null};
        await fulfill(requestId,currentRoom);
        await page.send('Runtime.evaluate',{expression:`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).at(-1).emit(${JSON.stringify({type:'room_event',action:'subtitle',sender:user.email,room:currentRoom})})`});return;
      }
      if(url.pathname.endsWith('/subtitle')){
        if(holdSubtitleStream){heldSubtitleStreams.push(requestId);return}
        if(subtitleStreamFailure)return fulfill(requestId,{error:'Subtitle fixture unavailable'},500);
        return fulfillSubtitle(requestId);
      }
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
    const pointer=async(expression)=>{
      const point=await evaluate(`(()=>{const node=${expression};if(!node)throw Error('Missing control');node.scrollIntoView({block:'nearest'});const r=node.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await page.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      await page.send('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
    };
    const openSelect=async(selector)=>{
      await waitFor(`document.querySelector(${JSON.stringify(selector)})?.disabled===false`);
      if(!await evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-expanded')==='true'`))await pointer(`document.querySelector(${JSON.stringify(selector)})`);
      await waitFor(`document.querySelector('[role="listbox"]')!==null`);
    };
    const select=async(selector,value)=>{
      await openSelect(selector);
      await pointer(`[...document.querySelectorAll('[role="listbox"] [role="option"]')].find(node=>node.dataset.value===${JSON.stringify(value)})`);
      await waitFor(`document.querySelector('[role="listbox"]')===null`);
    };
    const choices=async(selector,expected)=>{
      await openSelect(selector);
      await waitFor(`[...document.querySelectorAll('[role="listbox"] [role="option"]')].some(node=>node.dataset.value===${JSON.stringify(expected)})`);
      const values=await evaluate(`[...document.querySelectorAll('[role="listbox"] [role="option"]')].map(node=>node.dataset.value)`);
      await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
      await waitFor(`document.querySelector('[role="listbox"]')===null`);return values;
    };
    const socket=`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).at(-1)`;
    const emit=value=>evaluate(`${socket}.emit(${JSON.stringify(value)})`);
    const status=expected=>waitFor(`document.querySelector('[data-testid="watch-sync-status"]')?.dataset.syncState===${JSON.stringify(expected)}`);
    const mountRoom=async()=>{
      currentRoom={...room};authorized=true;
      const count=await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length`);
      await evaluate(`window.__view('downloader');window.__initialCode('ABC234')`);await waitFor(`document.querySelector('video')===null`);
      await evaluate(`window.__view('watch')`);
      await waitFor(`document.querySelector('video')!==null&&window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length>${count}`);
      await evaluate(`${socket}.open()`);await emit({type:'room_state',action:'initial',room:currentRoom});
    };
    await page.send('Page.navigate',{url:origin+'/__interface-flow'});
    await waitFor(`document.querySelector('[data-testid="watch-join-entry"]')!==null`);
    await waitFor(`document.querySelector('[data-testid="watch-create-source"]')?.getAttribute('role')==='combobox'`);
    assert.equal(await evaluate(`document.querySelector('[data-testid="watch-create-source"]').value`),'');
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
    await t.test('host-only controls block guest native timeline events while keeping local volume',async()=>{
      currentRoom={...room,host_email:user.email};await emit({type:'room_state',action:'sync',room:currentRoom});
      await waitFor(`document.querySelector('button[role="switch"]')!==null`);
      await evaluate(`document.querySelector('button[role="switch"]').click()`);
      await waitFor(`document.querySelector('button[role="switch"]')?.getAttribute('aria-checked')==='true'`);
      assert.equal(calls.findLast(call=>call.path.endsWith('/settings')).body.host_only,true);
      currentRoom={...currentRoom,host_email:room.host_email};await emit({type:'room_event',action:'settings',sender:room.host_email,room:currentRoom});
      await waitFor(`document.querySelector('button[role="switch"]')===null&&document.querySelector('[data-testid="watch-subtitle-select"]')?.disabled`);
      const before=await evaluate('window.__sent.length');
      for(const offset of [.5,68]){
        await evaluate(`(()=>{const video=document.querySelector('video');video.currentTime=${currentRoom.current_time_sec+offset};video.dispatchEvent(new Event('seeked'));video.volume=.2;video.dispatchEvent(new Event('volumechange'))})()`);
        assert.equal(await evaluate('window.__sent.length'),before);
        assert.ok(Math.abs(await evaluate('document.querySelector("video").currentTime')-currentRoom.current_time_sec)<.01);
      }
      assert.equal(await evaluate('document.querySelector("video").volume'),.2);
      assert.equal(await evaluate('document.querySelector("video").controls'),true);
      await emit({type:'room_error',code:'room.host_only',params:{},error:'Untranslated fallback',room:currentRoom});
      await waitFor(`window.__notices.some(notice=>notice.text.includes('房主')&&!notice.text.includes('fallback'))`);
      currentRoom={...currentRoom,host_only:false};await emit({type:'room_event',action:'settings',sender:room.host_email,room:currentRoom});
      await waitFor(`document.querySelector('[data-testid="watch-subtitle-select"]')?.disabled===false`);
    });
    await t.test('manual subtitles parse in a real TextTrack, clear, and retry a load failure',async()=>{
      assert.ok((await choices('[data-testid="watch-subtitle-select"]','downloads/movie.en.srt')).includes('downloads/movie.en.srt'));
      assert.equal(await evaluate('document.querySelector("video track")===null'),true);
      assert.equal(await evaluate('document.querySelector("[data-testid=watch-subtitle-select]").value'),'');
      await select('[data-testid="watch-subtitle-select"]','downloads/movie.en.srt');
      await waitFor(`document.querySelector('video track')!==null`);
      await evaluate(`document.querySelector('video track').track.mode='showing'`);
      await waitFor(`document.querySelector('video track')?.track.cues?.length===1`);
      assert.equal(await evaluate(`document.querySelector('video track').track.cues[0].text`),'Fixture subtitles');
      assert.equal(await evaluate(`document.querySelector('video track').track.cues[0].endTime`),10);
      await select('[data-testid="watch-subtitle-select"]','');await waitFor(`document.querySelector('video track')===null`);
      assert.equal(calls.findLast(call=>call.path.endsWith('/subtitles')&&call.method==='PUT').body.path,null);
      subtitleStreamFailure=true;await select('[data-testid="watch-subtitle-select"]','downloads/movie.en.srt');
      await waitFor(`document.querySelector('video track')!==null`);await evaluate(`document.querySelector('video track').track.mode='showing'`);
      await waitFor(`document.querySelector('video track')?.readyState===3`);
      await waitFor(`document.querySelector('[data-testid="watch-subtitle-error"]')!==null`);
      subtitleStreamFailure=false;holdSubtitleStream=true;
      const changes=calls.filter(call=>call.path.endsWith('/subtitles')&&call.method==='PUT').length;
      await evaluate(`document.querySelector('[data-testid="watch-subtitle-error"] button').click()`);
      await waitFor(`document.querySelector('video track')?.getAttribute('src')?.includes('retry=1')`);
      await evaluate(`document.querySelector('video track').track.mode='showing'`);
      assert.equal(await evaluate(`document.querySelector('[data-testid="watch-subtitle-error"] button')?.disabled`),true);
      await waitFor(`document.querySelector('[data-testid="watch-subtitle-error"] button')?.disabled===false`,15000);
      assert.equal(heldSubtitleStreams.length,1);
      await evaluate(`document.querySelector('[data-testid="watch-subtitle-error"] button').click()`);
      await waitFor(`document.querySelector('video track')?.getAttribute('src')?.includes('retry=2')`);
      await evaluate(`document.querySelector('video track').track.mode='showing'`);
      const until=Date.now()+15000;while(heldSubtitleStreams.length<2&&Date.now()<until)await pause(30);assert.equal(heldSubtitleStreams.length,2);
      holdSubtitleStream=false;
      for(const requestId of heldSubtitleStreams.splice(0))await fulfillSubtitle(requestId).catch(error=>{if(!/Invalid InterceptionId|Invalid state/.test(error.message))throw error});
      await waitFor(`document.querySelector('video track')?.track.cues?.length===1&&document.querySelector('[data-testid="watch-subtitle-error"]')===null`);
      assert.equal(calls.filter(call=>call.path.endsWith('/subtitles')&&call.method==='PUT').length,changes);
    });
    await t.test('a new video clears tracks and ignores late subtitle lists from an older revision',async()=>{
      holdSubtitleList=true;currentRoom={...currentRoom,media_revision:2,stream_url:'/other-held.mp4',subtitle_path:null,subtitle_url:null};
      await emit({type:'room_event',action:'switch_video',sender:room.host_email,room:currentRoom});
      const until=Date.now()+15000;while(!heldSubtitleLists.length&&Date.now()<until)await pause(30);assert.ok(heldSubtitleLists.length);
      assert.equal(await evaluate(`document.querySelector('video track')===null`),true);
      holdSubtitleList=false;currentRoom={...currentRoom,media_revision:3,stream_url:'/third-held.mp4'};
      await emit({type:'room_event',action:'switch_video',sender:room.host_email,room:currentRoom});
      for(const pending of heldSubtitleLists.splice(0))await fulfill(pending.requestId,pending.value);
      const subtitleChoices=await choices('[data-testid="watch-subtitle-select"]','downloads/newer.vtt');
      assert.ok(subtitleChoices.includes('downloads/newer.vtt'));assert.equal(subtitleChoices.includes('downloads/older.srt'),false);
      assert.equal(await evaluate(`document.querySelector('[data-testid="watch-subtitle-select"]').value`),'');
      await evaluate(`document.querySelector('video').dispatchEvent(new Event('loadedmetadata'))`);await status('ready');
      await emit({type:'room_event',action:'switch_video',sender:room.host_email,room:{...room,media_revision:2,stream_url:'/other-held.mp4',subtitle_path:'downloads/older.srt',subtitle_url:'/old-subtitle.vtt'}});
      assert.equal(await evaluate(`document.querySelector('video').getAttribute('src')`),'/third-held.mp4');
      assert.equal(await evaluate(`document.querySelector('video track')===null`),true);await status('ready');
      for(const action of ['chat','members','switch_video']){
        currentRoom={...currentRoom,current_time_sec:currentRoom.current_time_sec+10};
        await emit({type:'room_event',action,sender:user.email,room:currentRoom});await status('ready');
        assert.equal(await evaluate(`document.querySelector('video').currentTime`),currentRoom.current_time_sec);
      }
    });
    await t.test('reconnect preserves media, drops offline events and applies only the new socket snapshot',async()=>{
      await evaluate('window.__holdPlay=true;window.__oldVideo.__paused=true');
      await emit({type:'room_state',action:'sync',room:{...currentRoom,is_playing:true}});await status('applying');
      const count=await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length`);
      const before=await evaluate('window.__sent.length');
      await evaluate(`window.__beforeReconnect=${socket};window.__retainedSrc=window.__oldVideo.getAttribute('src');${socket}.close()`);await status('reconnecting');
      assert.equal(await evaluate('window.__oldVideo.paused'),false);
      assert.equal(await evaluate('window.__oldVideo.getAttribute("src")===window.__retainedSrc'),true);
      await evaluate(`window.__oldVideo.currentTime=80;window.__oldVideo.dispatchEvent(new Event('seeked'));window.__playResolvers.splice(0).forEach(resolve=>resolve())`);
      await status('reconnecting');
      await waitFor(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length>${count}`);
      await evaluate(`${socket}.open()`);await status('waiting');
      assert.equal(await evaluate('window.__sent.length'),before);
      await evaluate('window.__holdPlay=false');
      currentRoom={...currentRoom,is_playing:false,current_time_sec:37};await emit({type:'room_state',action:'initial',room:currentRoom});await status('ready');
      await evaluate(`window.__beforeReconnect.emit(${JSON.stringify({type:'room_state',action:'sync',room:{...room,current_time_sec:2}})})`);
      assert.equal(await evaluate('window.__oldVideo.currentTime'),37);
      assert.equal(await evaluate('window.__sent.length'),before);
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
    await t.test('format cards omit paths and an explicit MP3 bitrate survives format switches',async()=>{
      assert.equal(await evaluate(`document.querySelector('button[aria-pressed="true"]').textContent.trim()`),'原音频');
      assert.equal(await evaluate(`[...document.querySelectorAll('button[aria-pressed]')].some(node=>node.textContent.includes('downloads')||node.textContent.includes('applio/audios'))`),false);
      assert.equal(await evaluate(`document.querySelector('[aria-label="MP3 比特率"]')===null`),true);
      await click('MP3');await select('[aria-label="MP3 比特率"]','192');
      await input('input[type="url"]','https://example.invalid/bitrate-fixture');
      await evaluate(`document.querySelector('input[type="url"]').form.requestSubmit()`);
      await waitFor(`document.querySelector('input[type="url"]').value===''`);
      assert.equal(calls.findLast(call=>call.path==='/api/downloader/tasks'&&call.method==='POST').body.format_mode,'mp3_192k');
      await click('WAV');assert.equal(await evaluate(`document.querySelector('[aria-label="MP3 比特率"]')===null`),true);
      await click('MP3');assert.equal(await evaluate(`document.querySelector('[aria-label="MP3 比特率"]').value`),'192');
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
      assert.equal(await evaluate(`(()=>{const node=document.querySelector('[data-testid="watch-create-source"]');return node.tagName==='INPUT'||node.getAttribute('role')==='combobox'&&node.textContent.trim()===node.value})()`),true);
      await evaluate(`document.querySelector('[data-watch-scope="public"]').click()`);
      assert.ok((await choices('[data-testid="watch-create-source"]','public.mp4')).includes('public.mp4'));
      assert.equal(await evaluate(`document.querySelector('[data-testid="watch-create-source"]').value`),'');
      assert.equal(await evaluate(`document.querySelector('[data-testid="watch-create-source"]').value.includes('selected')`),false);
    });
    await t.test('StrictMode initial entry and switching rooms restore the stream after old-effect cleanup',async()=>{
      currentRoom={...room};
      await evaluate(`window.__view('downloader');window.__initialCode('ABC234')`);
      await waitFor(`document.querySelector('[data-testid="watch-join-entry"]')===null`);
      await evaluate(`window.__view('watch')`);
      await waitFor(`document.querySelector('video')?.getAttribute('src')==='/media-held.mp4'`);
      await evaluate(`window.__switchVideo=document.querySelector('video');window.__initialCode('DEF567')`);
      await waitFor(`document.querySelector('video')?.getAttribute('src')==='/other-held.mp4'`);
      assert.equal(await evaluate(`document.querySelector('video')===window.__switchVideo`),true);
      assert.equal(await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).at(-1).url.endsWith('/DEF567')`),true);
    });
    await t.test('fatal reconnect preflights stop on 401, 403 and 404 without reopening the room',async()=>{
      for(const failure of [401,403,404]){
        await mountRoom();const count=await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length`);
        preflightStatuses=[failure];await evaluate(`${socket}.close()`);
        await waitFor(`document.querySelector('video')===null&&document.querySelector('[data-testid="watch-join-entry"]')!==null`);
        await pause(1300);assert.equal(await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length`),count);
      }
    });
    await t.test('server and network failures back off, and leaving cancels a scheduled retry',async()=>{
      await mountRoom();const count=await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length`);
      const before=calls.filter(call=>call.path==='/api/watch/rooms/ABC234').length;
      preflightStatuses=[503,0];await evaluate(`${socket}.close()`);await status('reconnecting');
      await waitFor(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length>${count}`,15000);
      assert.equal(calls.filter(call=>call.path==='/api/watch/rooms/ABC234').length,before+3);
      await evaluate(`${socket}.open()`);await emit({type:'room_state',action:'initial',room:currentRoom});
      const lastCount=await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length`);
      await evaluate(`window.__leavingVideo=document.querySelector('video');${socket}.close();window.__view('downloader')`);
      await waitFor(`document.querySelector('video')===null`);await pause(1500);
      assert.equal(await evaluate(`window.__sockets.filter(socket=>socket.url.includes('/api/watch/ws/')).length`),lastCount);
      assert.equal(await evaluate(`window.__leavingVideo.paused&&!window.__leavingVideo.hasAttribute('src')`),true);
    });
    await t.test('new room navigation and leaving invalidate late create and join responses',async()=>{
      await evaluate(`window.__initialCode(null);window.__view('watch')`);
      await waitFor(`document.querySelector('[data-testid="watch-join-entry"]')!==null`);
      await evaluate(`window.__preset({scope:'personal',path:'root.mp4'})`);
      await waitFor(`document.querySelector('[data-testid="watch-create-source"]')?.value==='root.mp4'`);
      holdCreate=true;
      await evaluate(`document.querySelector('[data-testid="watch-create-source"]').form.requestSubmit()`);
      let until=Date.now()+15000;while(!heldCreate&&Date.now()<until)await pause(30);assert.ok(heldCreate);
      await input('[data-testid="watch-join-entry"]','DEF567');await click('加入');
      await waitFor(`document.querySelector('video')?.getAttribute('src')==='/other-held.mp4'`);
      const notices=await evaluate('window.__notices.length');
      holdCreate=false;await fulfill(heldCreate,{...room,title:'Late create'});heldCreate=null;
      await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      assert.equal(await evaluate(`document.querySelector('video').getAttribute('src')`),'/other-held.mp4');
      assert.equal(await evaluate('window.location.pathname'),'/watch/DEF567');
      assert.equal(await evaluate('window.__notices.length'),notices);

      holdRoomGet=true;await evaluate(`window.__initialCode('ABC234')`);
      until=Date.now()+15000;while(!heldRoomGets.length&&Date.now()<until)await pause(30);assert.equal(heldRoomGets.length,1);
      await evaluate(`window.__initialCode('DEF567')`);
      await waitFor(`document.querySelector('video')?.getAttribute('src')==='/other-held.mp4'&&window.location.pathname==='/watch/DEF567'`);
      await fulfill(heldRoomGets.shift(),room);
      await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      assert.equal(await evaluate(`document.querySelector('video').getAttribute('src')`),'/other-held.mp4');
      assert.equal(await evaluate('window.location.pathname'),'/watch/DEF567');

      await evaluate(`window.__initialCode('ABC234')`);
      until=Date.now()+15000;while(!heldRoomGets.length&&Date.now()<until)await pause(30);assert.equal(heldRoomGets.length,1);
      await click('离开');await waitFor(`document.querySelector('video')===null`);
      const noticesAfterLeave=await evaluate('window.__notices.length');
      holdRoomGet=false;await fulfill(heldRoomGets.shift(),{error:'Late join failure'},403);
      await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      assert.equal(await evaluate(`document.querySelector('video')===null`),true);
      assert.equal(await evaluate('window.location.pathname'),'/');
      assert.equal(await evaluate('window.__notices.length'),noticesAfterLeave);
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
