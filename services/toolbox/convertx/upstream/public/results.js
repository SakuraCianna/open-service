import { initializeLocale, applyBindings, bindText, bindError, responseError } from './i18n.js';
initializeLocale();
const webroot = document.querySelector("meta[name='webroot']").content;
const jobId = window.location.pathname.split('/').filter(Boolean).pop();
const main = document.querySelector('main');
const savedFiles = new Map();
let timer;
let lastError;
function applyTaskState() {
  applyBindings(main);
  for (const button of main.querySelectorAll('[data-save-file]')) {
    const state = savedFiles.get(button.dataset.saveFile);
    if (state) { button.disabled = true; bindText(button, state); }
  }
  const notice = document.getElementById('result-notice');
  if (notice && lastError) bindError(notice, lastError, lastError.code || 'error.progress');
  else if (notice) { notice.textContent = ''; delete notice.dataset.i18n; delete notice.dataset.i18nParams; }
}
async function refreshData() {
  if (main.querySelector('[data-complete]')?.dataset.complete === 'true') return;
  try {
    const response = await fetch(`${webroot}/progress/${jobId}`, { method: 'POST' });
    if (!response.ok) throw responseError(null, 'error.progress');
    const openDetails = [...main.querySelectorAll('tbody tr')].map(row => Boolean(row.querySelector('details[open]')));
    main.innerHTML = await response.text();
    [...main.querySelectorAll('tbody tr')].forEach((row, index) => { const details = row.querySelector('details'); if (details && openDetails[index]) details.open = true; });
    applyTaskState();
    timer = setTimeout(refreshData, 1000);
  } catch (error) {
    lastError = responseError(error, 'error.progress');
    applyTaskState();
  }
}
main.addEventListener('click', async event => {
  const button = event.target.closest('[data-save-file]');
  if (!button || button.disabled) return;
  const fileId = button.dataset.saveFile;
  lastError = undefined;
  savedFiles.set(fileId, 'saving');
  applyTaskState();
  try {
    const response = await fetch('/api/toolbox/convert/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job_id: Number(button.dataset.saveJob), file_id: Number(fileId) }) });
    const body = await response.json();
    if (!response.ok) throw responseError(body, 'error.save');
    savedFiles.set(fileId, 'saved');
  } catch (error) {
    savedFiles.delete(fileId);
    lastError = responseError(error, 'error.save');
    const current = main.querySelector(`[data-save-file="${fileId}"]`);
    if (current) { current.disabled = false; bindText(current, 'save'); }
  }
  applyTaskState();
});
document.addEventListener('convertx:locale', applyTaskState);
window.addEventListener('pagehide', () => clearTimeout(timer));
timer = setTimeout(refreshData, 700);
