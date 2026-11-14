import { Elysia, t } from "elysia";
import { removeUpload } from "../services/jobs";
import { userService } from "./user";
import { requestLocale, errorBody } from '../helpers/i18n';
export const deleteFile = new Elysia().use(userService).post("/delete", async ({ user, body, status, request }) => {
  try { await removeUpload(user, body.job_id, body.file_id); return { success: true }; }
  catch (error) { return status(400, errorBody(requestLocale(request), error, 'error.remove')); }
}, { auth: true, body: t.Object({ job_id: t.String(), file_id: t.Number() }) });
