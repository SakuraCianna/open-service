import { Elysia } from "elysia";
import { resultFile } from "../services/jobs";
import { userService } from "./user";
import { requestLocale, errorBody } from '../helpers/i18n';

export const download = new Elysia().use(userService)
  .get("/api/jobs/:jobId/files/:fileId", async ({ user, params, status, request }) => {
    try {
      const { path: _path, ...metadata } = await resultFile(user, params.jobId, params.fileId);
      return metadata;
    } catch { return status(404, errorBody(requestLocale(request), null, 'error.result')); }
  }, { auth: true })
  .get("/api/jobs/:jobId/files/:fileId/download", async ({ user, params, set, status, request }) => {
    try {
      const file = await resultFile(user, params.jobId, params.fileId);
      const asciiName = file.filename.replace(/[^\x20-\x7E]|["\\]/g, "_");
      set.headers["Content-Disposition"] = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`;
      set.headers["Content-Type"] = file.content_type;
      set.headers["Content-Length"] = String(file.size);
      set.headers["Cache-Control"] = "private, no-store";
      set.headers["X-Content-Type-Options"] = "nosniff";
      return Bun.file(file.path);
    } catch { return status(404, errorBody(requestLocale(request), null, 'error.result')); }
  }, { auth: true });
