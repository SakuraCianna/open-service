import { Elysia } from "elysia";
import { BaseHtml } from "../components/base";
import { Header } from "../components/header";
import type { Filename, Jobs } from "../db/types";
import { WEBROOT } from "../helpers/env";
import { DownloadIcon } from "../icons/download";
import { jobFiles, ownedJob, terminalStates } from "../services/jobs";
import { userService } from "./user";
import { requestLocale, errorBody, errorInfo, translator, type Locale } from '../helpers/i18n';
import { Text } from '../components/text';

export const statusLabels: Record<string, string> = { "not started":"待上传", uploaded:"已上传", pending:"排队中", "in progress":"转换中", completed:"已完成", failed:"失败", partial:"部分完成", cancelled:"已取消", interrupted:"服务重启，任务中断" };
function ResultsArticle({ job, files, locale }: { job: Jobs; files: Filename[]; locale: Locale }) {
  const done = terminalStates.has(job.status);
  const finished = files.filter((file) => terminalStates.has(file.status)).length;
  return (
    <article class="article" data-complete={done ? "true" : "false"}>
      <div class="mb-4 flex items-center justify-between">
        <h1 class="text-xl"><Text k={`status.${job.status}`} locale={locale} /></h1>
        {done ? <form action={`${WEBROOT}/delete/${job.id}`} method="POST"><button type="submit" class="btn-secondary"><Text k="delete" locale={locale} /></button></form> :
          <form action={`${WEBROOT}/cancel/${job.id}`} method="POST"><button type="submit" class="btn-secondary"><Text k="cancel" locale={locale} /></button></form>}
      </div>
      <progress max={Math.max(job.num_files, 1)} value={finished} class="mb-4 h-2 w-full" />
      <table class="w-full text-left [&_td]:p-4 [&_th]:p-4 [&_tr]:border-b [&_tr]:border-neutral-700">
        <thead><tr><th><Text k="file" locale={locale} /></th><th><Text k="status" locale={locale} /></th><th><Text k="actions" locale={locale} /></th></tr></thead>
        <tbody>{files.map((file) => <tr>
          <td class="result-name" safe>{file.output_file_name.replace(/^\d+-/, "") || file.file_name}</td>
          <td class="result-status"><Text k={`status.${file.status}`} locale={locale} />{file.error ? <details><summary><Text k="reason" locale={locale} /></summary><Text k={errorInfo(file.error, 'error.conversion').code} params={errorInfo(file.error).params} locale={locale} />{errorInfo(file.error).detail ? <pre safe>{errorInfo(file.error).detail}</pre> : null}</details> : null}</td>
          <td><div class="results-actions">{file.status === "completed" ? <>
            <a href={`${WEBROOT}/api/jobs/${job.id}/files/${file.id}/download`} download="" class="flex gap-2 text-accent-500"><DownloadIcon /><Text k="download" locale={locale} /></a>
            <button type="button" class="text-accent-500" data-i18n="save" data-save-file={file.id} data-save-job={job.id}>{translator(locale)('save')}</button>
          </> : null}</div></td>
        </tr>)}</tbody>
      </table>
      <p id="result-notice" role="status" />
    </article>
  );
}
export const results = new Elysia().use(userService)
  .get("/results/:jobId", ({ user, params, status, request }) => {
    const locale = requestLocale(request);
    try {
      const job = ownedJob(user, params.jobId);
      return <BaseHtml webroot={WEBROOT} locale={locale} titleKey="results"><><Header webroot={WEBROOT} locale={locale} /><main class="w-full flex-1 px-2 sm:px-4"><ResultsArticle job={job} files={jobFiles(job.id)} locale={locale} /></main><script type="module" src={`${WEBROOT}/results.js`} /></></BaseHtml>;
    } catch { return status(404, errorBody(locale, null, 'error.job')); }
  }, { auth:true })
  .post("/progress/:jobId", ({ user, params, status, request }) => {
    const locale = requestLocale(request);
    try { const job=ownedJob(user,params.jobId); return <ResultsArticle job={job} files={jobFiles(job.id)} locale={locale} />; }
    catch { return status(404, errorBody(locale, null, 'error.job')); }
  }, { auth:true })
  .get("/api/jobs/:jobId", ({ user, params, status, request }) => {
    try {
      const job = ownedJob(user, params.jobId);
      return { id:job.id, status:job.status, num_files:job.num_files, files:jobFiles(job.id).map((file) => ({id:file.id,filename:file.file_name,output_filename:file.output_file_name,status:file.status,error:file.error, ...(file.error ? {error_info:errorBody(requestLocale(request), file.error, 'error.conversion')} : {})})) };
    } catch { return status(404, errorBody(requestLocale(request), null, 'error.job')); }
  }, { auth:true });
