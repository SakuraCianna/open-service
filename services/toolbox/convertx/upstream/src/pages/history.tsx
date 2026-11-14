import { Elysia } from "elysia";
import { BaseHtml } from "../components/base";
import { Header } from "../components/header";
import db from "../db/db";
import { Jobs } from "../db/types";
import { WEBROOT } from "../helpers/env";
import { userService } from "./user";
import { requestLocale } from '../helpers/i18n';
import { Text } from '../components/text';

export const history = new Elysia().use(userService).get("/history", ({ user, request }) => {
  const locale = requestLocale(request);
  const jobs = db.query("SELECT * FROM jobs WHERE user_id = ? AND storage_dir = ? AND num_files > 0 ORDER BY id DESC LIMIT 200").as(Jobs).all(user.id, user.storageDir);
  return <BaseHtml webroot={WEBROOT} locale={locale} titleKey="historyTitle"><>
    <Header webroot={WEBROOT} locale={locale} /><main class="w-full flex-1 px-2 sm:px-4"><article class="article">
      <h1 class="mb-4 text-xl"><Text k="history" locale={locale} /></h1>
      {jobs.length ? <table class="w-full text-left [&_td]:p-4 [&_th]:p-4 [&_tr]:border-b [&_tr]:border-neutral-700">
        <thead><tr><th><Text k="time" locale={locale} /></th><th><Text k="file" locale={locale} /></th><th><Text k="status" locale={locale} /></th><th /></tr></thead>
        <tbody>{jobs.map((job) => <tr><td data-date={job.date_created} safe>{new Date(job.date_created).toLocaleString(locale, { timeZone:"Asia/Shanghai" })}</td><td>{job.num_files}</td><td><Text k={`status.${job.status}`} locale={locale} /></td><td><a class="text-accent-500" href={`${WEBROOT}/results/${job.id}`}><Text k="view" locale={locale} /></a></td></tr>)}</tbody>
      </table> : <a class="text-accent-500" href={`${WEBROOT}/`}><Text k="emptyHistory" locale={locale} /></a>}
    </article></main>
  </></BaseHtml>;
}, { auth:true });
