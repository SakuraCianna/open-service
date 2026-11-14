import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const origin = process.env.I18N_POC_ORIGIN || 'http://open-service-applio-i18n-poc:7860';
for (let attempt = 0; ; attempt++) {
  try { if ((await fetch(origin + '/config', {signal:AbortSignal.timeout(1000)})).ok) break; } catch {}
  if (attempt >= 100) throw new Error('Gradio fixture did not start');
  await pause(300);
}
await mkdir('/workspace/target/applio-i18n-poc/browser', { recursive: true });
const profile = await mkdtemp('/workspace/target/applio-i18n-poc/browser/profile-');
const browser = spawn('/usr/local/bin/chromium-test', ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, `--disk-cache-dir=${profile}/cache`, 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe'], env: {...process.env, HOME:profile,TMPDIR:profile,TEMP:profile,TMP:profile}});
let cdp;
try {
  const endpoint = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(new Error('Chromium timeout')), 15000);
    browser.stderr.on('data', chunk => { log += chunk; const match=log.match(/DevTools listening on (ws:\/\/\S+)/); if(match){clearTimeout(timer);resolve(match[1]);}});
  });
  const debugging = new URL(endpoint).origin.replace('ws:', 'http:');
  const targets = await (await fetch(debugging+'/json/list')).json();
  const socket = new WebSocket(targets.find(target=>target.type==='page').webSocketDebuggerUrl);
  await new Promise(resolve=>socket.addEventListener('open',resolve,{once:true}));
  const pending = new Map(); let next = 0;
  socket.addEventListener('message',({data})=>{const result=JSON.parse(data); if(result.id){const task=pending.get(result.id); pending.delete(result.id); result.error?task.reject(new Error(result.error.message)):task.resolve(result.result);}});
  cdp = (method,params={})=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
  const evaluate = async expression => { const result=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true}); if(result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails)); return result.result.value; };
  const wait = async expression => { const until=Date.now()+20000; while(Date.now()<until){if(await evaluate(expression))return;await pause(100);} throw new Error('Timed out: '+expression+'\n'+await evaluate('JSON.stringify({body:document.body.innerText,errors:window.__pocErrors,bridge:!!window.__openServiceLocaleBridge,lang:document.documentElement.lang,ack:document.querySelector("#open-service-locale-ack")?.innerText,input:document.querySelector("#open-service-locale-input textarea")?.value})')); };
  await cdp('Page.enable');await cdp('Runtime.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument',{source:`localStorage.setItem('open-service:locale','zh-CN');window.__pocErrors=[];window.addEventListener('error',e=>window.__pocErrors.push(e.message));window.addEventListener('unhandledrejection',e=>window.__pocErrors.push(String(e.reason)));`});
  await cdp('Page.navigate',{url:origin+'/'});
  if (process.env.I18N_NATIVE === '1') {
    await wait(`window.__openServiceLocaleBridge && document.querySelector('.applio-page-heading h1')?.innerText==='音频变声'`);
    assert.equal(await evaluate(`document.querySelectorAll('#applio-navigation .applio-nav-item').length`),10);
    assert.equal(await evaluate(`!!document.querySelector('.applio-nav-realtime,.applio-nav-tensorboard,#applio-page-realtime,#applio-page-tensorboard')`),false);
    await evaluate(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'en'}}))`);
    await wait(`document.querySelector('.applio-page-heading h1')?.innerText==='Convert Audio'`);
    await wait(`document.querySelector('#open-service-locale-ack')?.innerText.trim()==='en'`);
    await evaluate(`document.querySelector('#i18n-test-probe').click()`);
    await wait(`document.querySelector('#i18n-test-state')?.innerText.includes('session')`);
    const initialState=await evaluate(`(()=>{const text=document.querySelector('#i18n-test-state').innerText;return JSON.parse(text.slice(text.indexOf('{')));})()`);
    if (process.env.I18N_EXPECT_MODEL === '1') assert.ok(initialState.model?.endsWith('locale-check.pth'), 'Fixture model must actually be selected');
    const pages = [['tts','Text to Speech'],['models','Models'],['training','Training'],['blender','Voice Blender'],['audio','Audio Tools'],['plugins','Plugins'],['terminal','Terminal'],['settings','Settings'],['report','Report a Bug'],['inference','Convert Audio']];
    for (const [key,title] of pages) {
      await evaluate(`document.querySelector('.applio-nav-${key}').click()`);
      await wait(`document.querySelector('#applio-page-${key}')?.getBoundingClientRect().width>0 && document.querySelector('#applio-page-${key} h1')?.innerText===${JSON.stringify(title)}`);
    }
    await evaluate(`document.querySelector('.applio-nav-tts').click()`);
    await wait(`document.querySelector('#applio-page-tts textarea[placeholder="Enter text to synthesize"]')`);
    await evaluate(`window.__inputNode=document.querySelector('#applio-page-tts textarea[placeholder="Enter text to synthesize"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(window.__inputNode,'朋友的文本, kept as typed');window.__inputNode.dispatchEvent(new Event('input',{bubbles:true}));window.__modelInput=document.querySelector('#applio-page-inference input[role="combobox"]');window.__modelValue=window.__modelInput?.value;`);
    await evaluate(`document.querySelector('.applio-nav-plugins').click()`);
    await wait(`document.querySelector('#uvr-start')?.getBoundingClientRect().width>0`);
    await evaluate(`document.querySelector('#uvr-start').click()`);
    await wait(`document.querySelector('#uvr-status')?.innerText.includes('Upload or choose one audio file')`);
    await evaluate(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'zh-CN'}}))`);
    await wait(`document.querySelector('#uvr-status')?.innerText.includes('请上传或选择一份音频') && document.querySelector('#uvr-profile')?.innerText.includes('高质量')`);
    assert.equal(await evaluate(`window.__inputNode.value`),'朋友的文本, kept as typed');
    assert.equal(await evaluate(`window.__inputNode===document.querySelector('#applio-page-tts textarea[placeholder="输入要合成的文本"]')`),true);
    assert.equal(await evaluate(`window.__modelInput?.value===window.__modelValue`),true);
    await evaluate(`document.querySelector('.applio-nav-settings').click()`);
    await wait(`document.querySelector('[data-open-service-language="en"]')?.getBoundingClientRect().width>0`);
    await evaluate(`document.querySelector('[data-open-service-language="en"]').click()`);
    await wait(`document.querySelector('#applio-page-settings h1')?.innerText==='Settings'`);
    assert.equal(await evaluate(`localStorage.getItem('open-service:locale')`),'en');
    assert.ok(await evaluate(`document.cookie.includes('os_locale=en')`));
    await evaluate(`document.querySelector('.applio-nav-inference').click()`);
    await wait(`document.querySelector('#applio-page-inference')?.getBoundingClientRect().width>0`);
    await wait(`!document.querySelector('#applio-page-inference').innerText.includes('将音频拖放到此处') && !document.querySelector('#applio-page-inference').innerText.includes('批处理')`);
    await evaluate(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'zh-CN'}}));window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'en'}}));`);
    await wait(`document.querySelector('#open-service-locale-ack')?.innerText.trim()==='en'`);
    await evaluate(`document.querySelector('#i18n-test-probe').click()`);
    await pause(250);
    const finalState=await evaluate(`(()=>{const text=document.querySelector('#i18n-test-state').innerText;return JSON.parse(text.slice(text.indexOf('{')));})()`);
    assert.deepEqual(finalState,initialState);
    assert.deepEqual(await evaluate('window.__pocErrors'),[]);
    const report={ok:true,checks:['full_native_components','ten_native_pages','unconnected_features_absent','en_zh_navigation_and_html','uvr_queued_localized_error','uvr_status_retranslated','tts_input_and_node_preserved','model_value_preserved','native_language_picker_shared_storage_cookie','gradio_audio_and_batch_reactivity','rapid_locale_latest_wins'],initialState,finalState};
    await writeFile(process.env.I18N_REPORT_PATH || '/workspace/target/applio-i18n-poc/native-browser-report.json',JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));
  } else {
  await wait(`window.__openServiceLocaleBridge && document.querySelector('#poc-html')?.innerText.includes('语音') && document.querySelector('#poc-choice')?.innerText.includes('高质量')`);
  await evaluate(`window.__inputNode=document.querySelector('#poc-input textarea');window.__session=window.gradio_config;`);
  const snap = ()=>evaluate(`({input:document.querySelector('#poc-input textarea').value,choice:document.querySelector('#poc-choice input:checked')?.value,html:document.querySelector('#poc-html').innerText,button:document.querySelector('#poc-start').innerText,errors:window.__pocErrors})`);
  let initial=await snap();assert.equal(initial.input,'user content');assert.equal(initial.button,'开始分离');
  await evaluate(`document.querySelector('#poc-start').click()`);
  await wait(`document.querySelector('#poc-status')?.innerText.includes('正在分离')`);
  await evaluate(`localStorage.setItem('open-service:locale','en');window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'en'}}))`);
  await wait(`document.querySelector('#poc-html')?.innerText==='Voice' && document.querySelector('#poc-choice')?.innerText.includes('Quality') && document.querySelector('#poc-status')?.innerText.includes('Separating')`);
  assert.equal(await evaluate(`document.querySelector('#poc-input textarea')===window.__inputNode`),true);
  await wait(`document.querySelector('#poc-status')?.innerText.includes('Completed')`);
  const result=await evaluate(`JSON.parse(document.querySelector('#poc-result').innerText.slice(document.querySelector('#poc-result').innerText.indexOf('{')))`);
  assert.equal(result.input,'user content');assert.equal(result.profile,'quality');assert.ok(result.session);
  await evaluate(`window.dispatchEvent(new CustomEvent('open-service:locale',{detail:{locale:'zh-CN'}}))`);
  await wait(`document.querySelector('#poc-status')?.innerText.includes('已完成') && document.querySelector('#poc-choice')?.innerText.includes('高质量')`);
  const final=await snap();assert.equal(final.input,'user content');assert.equal(final.choice,initial.choice);assert.deepEqual(final.errors,[]);
  const report={ok:true,checks:['canonical_asset','saved_initial_zh','display_props','full_html','stable_choices','unchanged_input_node','running_progress_en','completed_message_zh','same_session'],initial,final,result};
  await writeFile('/workspace/target/applio-i18n-poc/poc-report.json',JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
  }
  socket.close();
} finally { browser.kill(); }
