import { Elysia, t } from "elysia";
import { addUpload } from "../services/jobs";
import { userService } from "./user";
import { requestLocale, errorBody } from '../helpers/i18n';

export const upload = new Elysia().use(userService).post("/upload", async ({ body, user, status, request }) => {
  try {
    const files = Array.isArray(body.file) ? body.file : [body.file];
    const uploaded = [];
    for (const file of files) uploaded.push(await addUpload(user, body.job_id, file));
    return { files: uploaded.map((file) => ({ id: file.id, filename: file.file_name })) };
  } catch (error) { return status(400, errorBody(requestLocale(request), error, 'error.upload')); }
}, { body: t.Object({ job_id: t.String(), file: t.Files({ maxSize: 512 * 1024 * 1024 }) }), auth: true });
