import { Elysia } from "elysia";
import { cancelJob, removeJob } from "../services/jobs";
import { WEBROOT } from "../helpers/env";
import { userService } from "./user";
import { requestLocale, errorBody } from '../helpers/i18n';
export const deleteJob = new Elysia().use(userService)
  .post("/delete/:jobId", async ({ user, params, redirect, status, request }) => {
    try { await removeJob(user, params.jobId); return redirect(`${WEBROOT}/history`, 303); }
    catch (error) { return status(409, errorBody(requestLocale(request), error, 'error.delete')); }
  }, { auth: true })
  .post("/cancel/:jobId", ({ user, params, redirect, status, request }) => {
    try { cancelJob(user, params.jobId); return redirect(`${WEBROOT}/results/${params.jobId}`, 303); }
    catch { return status(404, errorBody(requestLocale(request), null, 'error.job')); }
  }, { auth: true });
