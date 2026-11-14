const webroot = document.querySelector("meta[name='webroot']").content;
const jobId = document.getElementById("job_id").value;
const fileInput = document.querySelector('input[type="file"]');
const dropZone = document.getElementById("dropzone");
const convertButton = document.querySelector("input[type='submit']");
const selectContainer = document.querySelector("form .select_container");
const fileNames = [];
let pendingFiles = 0;
let formatSelected = false;
let fileType;
const notice = document.createElement("p");
notice.id = "notice";
notice.setAttribute("role", "status");
dropZone.after(notice);
function updateButton() { convertButton.disabled = pendingFiles > 0 || !formatSelected || fileNames.length === 0; }
function showError(error, fallback = 'error.generic') {
  if (!error) { notice.textContent = ''; delete notice.dataset.i18n; delete notice.dataset.i18nParams; }
  else bindError(notice, error, fallback);
}
dropZone.addEventListener("dragover", (e) => { e.preventDefault(); dropZone.classList.add("dragover"); });
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
dropZone.addEventListener("drop", (e) => {
  e.preventDefault(); dropZone.classList.remove("dragover");
  for (const file of e.dataTransfer.files) handleFile(file);
});
fileInput.addEventListener("change", (e) => { for (const file of e.target.files) handleFile(file); fileInput.value = ""; });
function updateSearchBar() {
  const search = document.querySelector("input[name='convert_to_search']");
  const popup = document.querySelector(".convert_to_popup");
  const select = document.querySelector("select[name='convert_to']");
  if (!popup || !select) return;
  search.oninput = () => {
    formatSelected = false; updateButton();
    for (const group of popup.querySelectorAll(".convert_to_group")) {
      let visible = 0;
      for (const target of group.querySelectorAll(".target")) {
        const match = target.dataset.target.includes(search.value.toLowerCase());
        target.classList.toggle("hidden", !match); if (match) visible++;
      }
      group.classList.toggle("hidden", !visible);
    }
  };
  search.onfocus = () => { popup.classList.remove("hidden"); popup.classList.add("flex"); };
  search.onblur = () => setTimeout(() => { popup.classList.add("hidden"); popup.classList.remove("flex"); }, 120);
  for (const target of popup.querySelectorAll(".target")) target.onclick = () => {
    select.value = target.dataset.value; search.value = target.dataset.target.toUpperCase();
    const compression = document.querySelector(".conversion-options");
    compression.hidden = !["ffmpeg", "imagemagick"].includes(target.dataset.converter);
    document.querySelector("[data-image-quality]").hidden = target.dataset.converter !== "imagemagick";
    formatSelected = true; updateButton(); popup.classList.add("hidden"); popup.classList.remove("flex");
  };
}
async function handleFile(file) {
  const row = document.createElement("tr");
  for (const text of [file.name, `${(file.size / 1024).toFixed(1)} KB`]) {
    const cell = document.createElement("td"); cell.textContent = text; row.append(cell);
  }
  const cell = document.createElement("td");
  const progress = document.createElement("progress"); progress.max = 100;
  cell.append(progress); row.append(cell); document.getElementById("file-list").append(row);
  pendingFiles++; updateButton(); showError("");
  if (!fileType) {
    fileType = file.name.split(".").pop().toLowerCase();
    try {
      const response = await fetch(`${webroot}/conversions`, { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({fileType}) });
      if (!response.ok) throw responseError(null, 'error.formats');
      selectContainer.innerHTML = await response.text(); applyBindings(selectContainer); updateSearchBar();
    } catch (error) { showError(error, 'error.formats'); }
  }
  const form = new FormData(); form.append("job_id", jobId); form.append("file", file, file.name);
  const xhr = new XMLHttpRequest(); xhr.open("POST", `${webroot}/upload`);
  xhr.upload.onprogress = (event) => { if(event.lengthComputable) progress.value = event.loaded / event.total * 100; };
  xhr.onload = () => {
    pendingFiles--;
    let body; try { body=JSON.parse(xhr.responseText); } catch { body={code:'error.upload'}; }
    if (xhr.status >= 200 && xhr.status < 300 && body.files?.[0]) {
      const uploaded = body.files[0]; fileNames.push(uploaded.id);
      cell.textContent = ""; const remove = document.createElement("button"); remove.type="button"; bindText(remove, 'remove');
      remove.onclick = async () => {
        remove.disabled = true;
        try {
          const response=await fetch(`${webroot}/delete`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({job_id:jobId,file_id:uploaded.id})});
          if(!response.ok) throw responseError(await response.json().catch(() => null), 'error.remove');
          fileNames.splice(fileNames.indexOf(uploaded.id),1); row.remove();
          if(!fileNames.length) { fileType=null; formatSelected=false; }
          updateButton();
        } catch(error) { showError(error, 'error.remove'); remove.disabled=false; }
      };
      cell.append(remove);
    } else { row.remove(); showError(responseError(body, 'error.upload'), 'error.upload'); }
    updateButton();
  };
  xhr.onerror = () => { pendingFiles--; row.remove(); showError(responseError(null, 'error.uploadInterrupted'), 'error.uploadInterrupted'); updateButton(); };
  xhr.send(form);
}
document.querySelector(`form[action='${webroot}/convert']`).addEventListener("submit", async (event) => {
  event.preventDefault();
  document.getElementById("file_names").value = JSON.stringify(fileNames);
  convertButton.disabled = true;
  try {
    const response = await fetch(`${webroot}/convert`, { method:"POST", headers:{Accept:"application/json"}, body:new URLSearchParams(new FormData(event.currentTarget)) });
    const body = await response.json();
    if (!response.ok || !body.location) throw responseError(body, 'error.start');
    window.location.assign(body.location);
  } catch (error) { showError(error, 'error.start'); updateButton(); }
});
updateSearchBar();
import { initializeLocale, applyBindings, bindText, responseError, bindError } from './i18n.js';
initializeLocale();
