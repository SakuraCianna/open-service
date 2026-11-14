import { Elysia, t } from "elysia";
import { WEBROOT } from "../helpers/env";
import { normalizeFiletype } from "../helpers/normalizeFiletype";
import { queueJob } from "../services/jobs";
import { userService } from "./user";
import { requestLocale, errorBody } from '../helpers/i18n';

export const convert = new Elysia().use(userService).post("/convert", ({ body, user, request, redirect, status }) => {
  try {
    const [target, converter] = body.convert_to.split(",");
    if (!target || !converter) throw new Error("请选择转换格式。");
    const job = queueJob(user, body.job_id, normalizeFiletype(target), converter, {
      preset: body.preset ?? "balanced", resolution: body.resolution ?? "original", quality: Number(body.quality ?? 85),
    });
    const location = `${WEBROOT}/results/${job.id}`;
    if (request.headers.get("accept")?.includes("application/json")) return status(202, { job_id: job.id, location });
    return redirect(location, 303);
  } catch (error) { return status(400, errorBody(requestLocale(request), error, 'error.start')); }
}, {
  auth: true,
  body: t.Object({
    job_id: t.String(), convert_to: t.String(), file_names: t.Optional(t.String()),
    preset: t.Optional(t.Union([t.Literal("small"), t.Literal("balanced"), t.Literal("quality")])),
    resolution: t.Optional(t.Union([t.Literal("original"), t.Literal("1080"), t.Literal("720"), t.Literal("480")])),
    quality: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })),
  }),
});
