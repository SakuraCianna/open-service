/** @type {Record<string, { 'zh-CN': string, en: string }>} */
export const messages = {
  title: { 'zh-CN': '格式转换', en: 'File converter' },
  results: { 'zh-CN': '转换结果', en: 'Conversion results' },
  history: { 'zh-CN': '任务记录', en: 'History' },
  historyTitle: { 'zh-CN': '转换记录', en: 'Conversion history' },
  navigation: { 'zh-CN': '转换任务', en: 'Conversion tasks' },
  new: { 'zh-CN': '新建转换', en: 'New conversion' },
  choose: { 'zh-CN': '选择文件', en: 'Choose files' },
  drop: { 'zh-CN': '，或拖到这里', en: ' or drop them here' },
  search: { 'zh-CN': '搜索目标格式', en: 'Search output formats' },
  target: { 'zh-CN': '目标格式', en: 'Output format' },
  compression: { 'zh-CN': '压缩', en: 'Compression' },
  small: { 'zh-CN': '体积优先', en: 'Smaller file' },
  balanced: { 'zh-CN': '均衡', en: 'Balanced' },
  quality: { 'zh-CN': '画质优先', en: 'Higher quality' },
  resolution: { 'zh-CN': '分辨率', en: 'Resolution' },
  original: { 'zh-CN': '原始尺寸', en: 'Original size' },
  imageQuality: { 'zh-CN': '图片质量', en: 'Image quality' },
  start: { 'zh-CN': '开始转换', en: 'Convert' },
  license: { 'zh-CN': '许可与来源', en: 'License and source' },
  fullLicense: { 'zh-CN': '许可全文', en: 'Full license' },
  file: { 'zh-CN': '文件', en: 'File' },
  status: { 'zh-CN': '状态', en: 'Status' },
  actions: { 'zh-CN': '操作', en: 'Actions' },
  delete: { 'zh-CN': '删除任务', en: 'Delete task' },
  cancel: { 'zh-CN': '取消', en: 'Cancel' },
  reason: { 'zh-CN': '原因', en: 'Details' },
  download: { 'zh-CN': '下载', en: 'Download' },
  save: { 'zh-CN': '保存到网盘', en: 'Save to Drive' },
  saving: { 'zh-CN': '保存中…', en: 'Saving…' },
  saved: { 'zh-CN': '已保存', en: 'Saved' },
  remove: { 'zh-CN': '移除', en: 'Remove' },
  time: { 'zh-CN': '时间', en: 'Time' },
  view: { 'zh-CN': '查看', en: 'View' },
  emptyHistory: { 'zh-CN': '选择文件开始转换', en: 'Choose files to start converting' },
  language: { 'zh-CN': '语言', en: 'Language' },
  converters: { 'zh-CN': '转换引擎', en: 'Converters' },
  converter: { 'zh-CN': '引擎', en: 'Converter' },
  fromCount: { 'zh-CN': '输入格式（数量）', en: 'Input formats (count)' },
  toCount: { 'zh-CN': '输出格式（数量）', en: 'Output formats (count)' },
  'status.not started': { 'zh-CN': '待上传', en: 'Awaiting files' },
  'status.uploaded': { 'zh-CN': '已上传', en: 'Uploaded' },
  'status.pending': { 'zh-CN': '排队中', en: 'Queued' },
  'status.in progress': { 'zh-CN': '转换中', en: 'Converting' },
  'status.completed': { 'zh-CN': '已完成', en: 'Completed' },
  'status.failed': { 'zh-CN': '失败', en: 'Failed' },
  'status.partial': { 'zh-CN': '部分完成', en: 'Partially completed' },
  'status.cancelled': { 'zh-CN': '已取消', en: 'Cancelled' },
  'status.interrupted': { 'zh-CN': '服务重启，任务中断', en: 'Interrupted by a service restart' },
  'error.login': { 'zh-CN': '请先登录门户。', en: 'Sign in to Open-Service first.' },
  'error.page': { 'zh-CN': '找不到页面。', en: 'Page not found.' },
  'error.request': { 'zh-CN': '请求参数无效。', en: 'Invalid request parameters.' },
  'error.generic': { 'zh-CN': '请求未完成，请重试。', en: 'The request could not finish. Try again.' },
  'error.unsupported': { 'zh-CN': '暂不支持此文件格式。', en: 'This file format is not supported.' },
  'error.formats': { 'zh-CN': '无法读取转换格式。', en: 'Could not load output formats.' },
  'error.upload': { 'zh-CN': '上传失败，请重试。', en: 'Upload failed. Try again.' },
  'error.uploadInterrupted': { 'zh-CN': '上传中断，请重新选择文件。', en: 'Upload interrupted. Choose the files again.' },
  'error.remove': { 'zh-CN': '移除失败。', en: 'Could not remove the file.' },
  'error.start': { 'zh-CN': '无法开始转换，请重试。', en: 'Could not start the conversion. Try again.' },
  'error.progress': { 'zh-CN': '无法读取任务状态，请刷新重试。', en: 'Could not read the task status. Refresh to try again.' },
  'error.save': { 'zh-CN': '保存失败，请重试。', en: 'Could not save the file. Try again.' },
  'error.job': { 'zh-CN': '找不到任务。', en: 'Task not found.' },
  'error.result': { 'zh-CN': '找不到转换文件。', en: 'Converted file not found.' },
  'error.select': { 'zh-CN': '请选择转换格式。', en: 'Choose an output format.' },
  'error.delete': { 'zh-CN': '无法删除任务。', en: 'Could not delete the task.' },
  'error.filename': { 'zh-CN': '文件名无效。', en: 'Invalid filename.' },
  'error.path': { 'zh-CN': '文件路径超出任务目录。', en: 'The file path is outside the task directory.' },
  'error.directory': { 'zh-CN': '任务目录无效或包含链接。', en: 'The task directory is invalid or contains a link.' },
  'error.fileLink': { 'zh-CN': '文件无效或包含链接。', en: 'The file is invalid or contains a link.' },
  'error.outputExists': { 'zh-CN': '输出文件已存在，请使用新的文件名。', en: 'The output file already exists. Choose a different filename.' },
  'error.identity': { 'zh-CN': '任务身份无效。', en: 'Invalid task identity.' },
  'error.ipc': { 'zh-CN': '任务 IPC 归属无效。', en: 'Invalid task IPC ownership.' },
  'error.ipcPath': { 'zh-CN': '工作区根目录过长，无法创建文档 IPC。', en: 'The workspace path is too long for document IPC.' },
  'error.ipcOwner': { 'zh-CN': '任务 IPC 归属不匹配。', en: 'Task IPC ownership does not match.' },
  'error.id': { 'zh-CN': '任务或文件编号无效。', en: 'Invalid task or file ID.' },
  'error.newTask': { 'zh-CN': '该任务已开始，请新建任务。', en: 'This task has started. Create a new task.' },
  'error.fileCount': { 'zh-CN': '每个任务最多100个文件。', en: 'A task can contain up to 100 files.' },
  'error.fileSize': { 'zh-CN': '单个文件须大于0且不超过512 MB。', en: 'Each file must be larger than 0 and no larger than 512 MB.' },
  'error.extension': { 'zh-CN': '文件名或扩展名无效。', en: 'Invalid filename or extension.' },
  'error.removeRunning': { 'zh-CN': '任务已开始，不能移除输入文件。', en: 'The task has started. Input files cannot be removed.' },
  'error.fileMissing': { 'zh-CN': '找不到文件。', en: 'File not found.' },
  'error.started': { 'zh-CN': '任务已经开始。', en: 'The task has already started.' },
  'error.uploadBusy': { 'zh-CN': '文件仍在上传或移除，请稍后重试。', en: 'Files are still being uploaded or removed. Try again shortly.' },
  'error.noFiles': { 'zh-CN': '请先上传文件。', en: 'Upload files first.' },
  'error.mixedFormat': { 'zh-CN': '所选格式不支持任务中的全部文件。', en: 'The output format does not support all files in this task.' },
  'error.noOutput': { 'zh-CN': '转换没有生成有效文件。', en: 'The conversion did not produce a valid file.' },
  'error.conversion': { 'zh-CN': '转换失败。', en: 'Conversion failed.' },
  'error.prepare': { 'zh-CN': '无法准备任务工作区。', en: 'Could not prepare the task workspace.' },
  'error.completedFile': { 'zh-CN': '找不到已完成的文件。', en: 'Completed file not found.' },
  'error.emptyResult': { 'zh-CN': '转换文件为空。', en: 'The converted file is empty.' },
  'error.deleteLink': { 'zh-CN': '任务目录包含链接，已拒绝删除。', en: 'The task directory contains a link and cannot be deleted.' },
  'error.wait': { 'zh-CN': '请先等待上传结束，或取消任务并等待结束。', en: 'Wait for uploads to finish, or cancel the task and wait for it to stop.' },
  'error.cancelled': { 'zh-CN': '任务已取消。', en: 'The task was cancelled.' },
  'error.linux': { 'zh-CN': '转换程序仅可在 Linux 容器内运行。', en: 'The converter must run in a Linux container.' },
  'error.command': { 'zh-CN': '转换命令无效。', en: 'Invalid conversion command.' },
  'error.timeout': { 'zh-CN': '转换超时，请缩小文件后重试。', en: 'The conversion timed out. Try a smaller file.' },
  'error.context': { 'zh-CN': '缺少任务上下文。', en: 'The task context is missing.' },
  'error.options': { 'zh-CN': '压缩选项无效。', en: 'Invalid compression options.' },
  'error.workspace': { 'zh-CN': '任务工作区无效。', en: 'Invalid task workspace.' },
  'error.unsupportedConversion': { 'zh-CN': '暂不支持此格式转换。', en: 'This conversion is not supported.' },
  'error.emptyInput': { 'zh-CN': '输入文件为空。', en: 'The input file is empty.' },
  'error.engine': { 'zh-CN': '{{engine}} 转换失败（{{exit}}）。', en: '{{engine}} conversion failed ({{exit}}).' },
};

/** @param {unknown} value @returns {'zh-CN'|'en'|undefined} */
export function canonicalLocale(value) { return value === 'zh-CN' || value === 'en' ? value : undefined; }
/** @param {string} locale @param {string} key @param {Record<string,unknown>} [params] */
export function translate(locale, key, params = {}) {
  return (messages[key]?.[locale === 'en' ? 'en' : 'zh-CN'] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) => String(params[name] ?? `{{${name}}}`));
}

let browserLocale = 'zh-CN';
let initialized = false;
let coreMessages = {};
const hasMessage = key => Boolean(messages[key] || coreMessages[key]);
export function readLocale() {
  try { const saved = canonicalLocale(localStorage.getItem('open-service:locale')); if (saved) return saved; } catch { /* Storage may be disabled. */ }
  const cookie = canonicalLocale(document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith('os_locale='))?.slice(10));
  if (cookie) return cookie;
  for (const language of navigator.languages || [navigator.language]) {
    if (/^en(?:-|$)/i.test(language)) return 'en';
    if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
  }
  return 'zh-CN';
}
/** @param {string} key @param {Record<string,unknown>} [params] */
export function text(key, params = {}) {
  const template = coreMessages[key]?.[browserLocale];
  return template ? template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params[name] ?? `{{${name}}}`)) : translate(browserLocale, key, params);
}
/** @param {HTMLElement} element @param {string} key @param {Record<string,unknown>} [params] */
export function bindText(element, key, params = {}) {
  element.dataset.i18n = key;
  element.dataset.i18nParams = JSON.stringify(params);
  element.textContent = text(key, params);
}
export function responseError(body, fallback) {
  const error = new Error(body?.message || body?.error || text(fallback));
  error.code = hasMessage(body?.code) ? body.code : fallback;
  error.params = body?.params || {};
  return error;
}
export function bindError(element, error, fallback) {
  bindText(element, hasMessage(error?.code) ? error.code : fallback, error?.params || {});
}
/** @param {ParentNode} [root] */
export function applyBindings(root = document) {
  for (const element of root.querySelectorAll('[data-i18n]')) {
    const params = JSON.parse(element.getAttribute('data-i18n-params') || '{}');
    element.textContent = text(element.getAttribute('data-i18n'), params);
  }
  for (const attr of ['placeholder', 'value', 'aria-label']) for (const element of root.querySelectorAll(`[data-i18n-${attr}]`)) {
    element.setAttribute(attr, text(element.getAttribute(`data-i18n-${attr}`)));
  }
  for (const element of root.querySelectorAll('[data-date]')) element.textContent = new Date(element.getAttribute('data-date')).toLocaleString(browserLocale, { timeZone: 'Asia/Shanghai' });
}
function applyLocale(locale) {
  browserLocale = locale;
  document.documentElement.lang = locale;
  applyBindings();
  document.dispatchEvent(new CustomEvent('convertx:locale', { detail: { locale } }));
}
export function initializeLocale() {
  if (initialized) return;
  initialized = true;
  try { coreMessages = JSON.parse(document.getElementById('core-messages')?.textContent || '{}'); } catch { coreMessages = {}; }
  applyLocale(readLocale());
  window.addEventListener('storage', event => { if (event.key === 'open-service:locale' || event.key === null) applyLocale(readLocale()); });
  window.addEventListener('open-service:locale', event => { const locale = canonicalLocale(event.detail?.locale); if (locale) applyLocale(locale); });
  const button = document.querySelector('[data-language]');
  if (button) {
    button.hidden = window.self !== window.top;
    const update = () => { button.textContent = browserLocale === 'en' ? '中文' : 'EN'; };
    document.addEventListener('convertx:locale', update);
    update();
    button.addEventListener('click', () => {
      const locale = browserLocale === 'en' ? 'zh-CN' : 'en';
      try { localStorage.setItem('open-service:locale', locale); } catch { /* Current page still works. */ }
      document.cookie = `os_locale=${locale}; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === 'https:' ? '; Secure' : ''}`;
      window.dispatchEvent(new CustomEvent('open-service:locale', { detail: { locale } }));
    });
  }
}
