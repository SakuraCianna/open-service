import { html } from "@elysiajs/html";
import { staticPlugin } from "@elysiajs/static";
import { Elysia } from "elysia";
import db from "./db/db";
import { WEBROOT } from "./helpers/env";
import { chooseConverter } from "./pages/chooseConverter";
import { convert } from "./pages/convert";
import { deleteFile } from "./pages/deleteFile";
import { deleteJob } from "./pages/deleteJob";
import { download } from "./pages/download";
import { history } from "./pages/history";
import { listConverters } from "./pages/listConverters";
import { results } from "./pages/results";
import { root } from "./pages/root";
import { upload } from "./pages/upload";
import { readCoreIdentity } from "./services/user";
import { stopAllJobs } from "./services/jobs";
import { requestLocale, errorBody } from './helpers/i18n';

process.getBuiltinModule = require;
export function createApp() {
  return new Elysia({ prefix: WEBROOT, serve: { maxRequestBodySize: 513 * 1024 * 1024 } })
    .onBeforeHandle(({ request, status, set }) => {
      const pathname = new URL(request.url).pathname;
      set.headers["Cache-Control"] = "private, no-store";
      set.headers["X-Content-Type-Options"] = "nosniff";
      if (pathname !== `${WEBROOT}/healthcheck` && !readCoreIdentity(request)) return status(401, errorBody(requestLocale(request), null, 'error.login'));
    })
    .use(html())
    .use(staticPlugin({ assets: "public", prefix: "", alwaysStatic: false }))
    .use(root).use(upload).use(history).use(convert).use(download).use(deleteJob).use(results).use(deleteFile).use(listConverters).use(chooseConverter)
    .get("/healthcheck", () => ({ status: "ok" }))
    .onError(({ code, status, request }) => {
      const locale = requestLocale(request);
      if (code === "NOT_FOUND") return status(404, errorBody(locale, null, 'error.page'));
      if (code === "VALIDATION") return status(400, errorBody(locale, null, 'error.request'));
      return status(500, errorBody(locale, null));
    });
}
if (import.meta.main) {
  const app = createApp().listen(Number(process.env.PORT ?? 3000));
  console.log(`ConvertX worker listening on ${app.server?.port}${WEBROOT}`);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    stopAllJobs();
    await app.stop();
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
