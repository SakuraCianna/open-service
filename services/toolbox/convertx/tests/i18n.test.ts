import { expect, test } from 'bun:test';
import { createApp } from '../src/index';
import { errorInfo, errorBody, requestLocale } from '../src/helpers/i18n';
import { messages, translate } from '../public/i18n.js';
import { coreMessages } from '../src/helpers/coreMessages';
import { newJob, addUpload } from '../src/services/jobs';

const app = createApp();
const base = 'http://worker/toolbox/convert';
const user = {id:303, storageDir:'i18n-test'};
function call(path: string, locale: string, init: RequestInit = {}) {
  return app.handle(new Request(base + path, {...init, headers: {
    'x-open-service-user-id': String(user.id), 'x-open-service-storage-dir': user.storageDir,
    'x-open-service-locale': locale, ...init.headers,
  }}));
}
test('all catalogue parameters match and both languages are local', () => {
  for (const values of Object.values(messages)) {
    expect(values.en).toBeTruthy(); expect(values['zh-CN']).toBeTruthy();
    expect([...values.en.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]).sort()).toEqual([...values['zh-CN'].matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]).sort());
  }
  expect(translate('en', 'error.engine', {engine:'ffmpeg',exit:1})).toBe('ffmpeg conversion failed (1).');
  expect(coreMessages['conversion.result_missing']).toEqual({ 'zh-CN':'转换产物不存在', en:'The converted file was not found' });
});
test('request locales stay isolated across concurrent pages and errors', async () => {
  const outcomes = await Promise.all(Array.from({length:24}, async (_, index) => {
    const locale = index % 2 ? 'en' : 'zh-CN';
    const response = await call('/results/999999999', locale);
    const body = await response.json();
    expect(response.status).toBe(404); expect(body.code).toBe('error.job');
    expect(body.message).toBe(locale === 'en' ? 'Task not found.' : '找不到任务。');
    return true;
  }));
  expect(outcomes.every(Boolean)).toBe(true);
  expect(requestLocale(new Request(base,{headers:{'x-open-service-locale':'fr','cookie':'os_locale=en'}}))).toBe('zh-CN');
});
test('every server page and progress fragment bind text without changing user content', async () => {
  const job = await newJob(user);
  await addUpload(user,job.id,new File(['# user content\n'], '用户标题.md'));
  for (const locale of ['zh-CN','en']) {
    for (const path of ['/', '/history', '/converters', `/results/${job.id}`]) {
      const response = await call(path,locale);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain(`lang="${locale}"`);
      expect(html).toContain('data-i18n=');
      expect(html).toContain('/toolbox/convert/locale-init.js');
      expect(html).toContain('id="core-messages"');
      expect(html).toContain('drive.quota_exceeded');
      expect(html).toContain(locale === 'en' ? 'License and source' : '许可与来源');
    }
    const progress = await (await call(`/progress/${job.id}`,locale,{method:'POST'})).text();
    expect(progress).toContain('用户标题.md');
    expect(progress).toContain(locale === 'en' ? 'Awaiting files' : '待上传');
  }
});
test('API errors preserve stable codes and parameters with translated summaries', async () => {
  const job = await newJob(user);
  const response = await call('/convert','en',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({job_id:String(job.id),convert_to:'pdf,libreoffice'})});
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({code:'error.noFiles',params:{},message:'Upload files first.'});
  expect(errorInfo('ffmpeg 转换失败（1）。 native detail')).toEqual({code:'error.engine',params:{engine:'ffmpeg',exit:'1'},detail:'native detail'});
  expect(errorBody('en',new Error('文件路径超出任务目录。'))).toMatchObject({code:'error.path',message:'The file path is outside the task directory.'});
  const unsupported = await (await call('/conversions','en',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({fileType:'unknown'})})).text();
  expect(unsupported).toContain('This file format is not supported.');
});
