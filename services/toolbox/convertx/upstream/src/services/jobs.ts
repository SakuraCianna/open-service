import { randomUUID } from "node:crypto";
import { constants, closeSync, openSync } from "node:fs";
import { lstat, rm, unlink, readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import sanitize from "sanitize-filename";
import db from "../db/db";
import { Filename, Jobs } from "../db/types";
import { mainConverter, getPossibleTargets } from "../converters/main";
import { normalizeFiletype, normalizeOutputFiletype } from "../helpers/normalizeFiletype";
import type { CoreIdentity } from "./user";
import { createJobWorkspace, getJobWorkspace, assertSafeFile } from "./workspace";

export const terminalStates = new Set(["completed", "failed", "partial", "cancelled", "interrupted"]);
const inputChanges = new Map<number, number>();
function finishInputChange(jobId: number): void {
  const remaining = (inputChanges.get(jobId) ?? 1) - 1;
  if (remaining > 0) inputChanges.set(jobId, remaining);
  else inputChanges.delete(jobId);
}
export function parseId(value: unknown): number {
  const text = String(value ?? "");
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("任务或文件编号无效。");
  return Number(text);
}
export function ownedJob(user: CoreIdentity, id: unknown): Jobs {
  const job = db.query("SELECT * FROM jobs WHERE id = ? AND user_id = ? AND storage_dir = ?").as(Jobs).get(parseId(id), user.id, user.storageDir);
  if (!job) throw new Error("找不到任务。");
  return job;
}
export function jobFiles(jobId: number): Filename[] {
  return db.query("SELECT * FROM file_names WHERE job_id = ? ORDER BY id").as(Filename).all(jobId);
}
export async function newJob(user: CoreIdentity): Promise<Jobs> {
  const row = db.query("INSERT INTO jobs (user_id, storage_dir, date_created) VALUES (?, ?, ?) RETURNING *").as(Jobs).get(user.id, user.storageDir, new Date().toISOString())!;
  await createJobWorkspace(user, row.id);
  return row;
}
export async function addUpload(user: CoreIdentity, id: unknown, file: File): Promise<Filename> {
  const job = ownedJob(user, id);
  if (job.status !== "not started") throw new Error("该任务已开始，请新建任务。");
  if (jobFiles(job.id).length + (inputChanges.get(job.id) ?? 0) >= 100) throw new Error("每个任务最多100个文件。");
  if (!file.size || file.size > 512 * 1024 * 1024) throw new Error("单个文件须大于0且不超过512 MB。");
  const filename = sanitize(file.name).trim();
  const ext = extname(filename).toLowerCase();
  if (!filename || !/^\.[a-z0-9]{1,12}$/.test(ext)) throw new Error("文件名或扩展名无效。");
  inputChanges.set(job.id, (inputChanges.get(job.id) ?? 0) + 1);
  try {
    const ws = await getJobWorkspace(user, job.id);
    const internal = randomUUID() + ext;
    const path = join(ws.input, internal);
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    await Bun.write(path, file);
    await assertSafeFile(ws.input, path);
    return db.query("INSERT INTO file_names (job_id, file_name, input_file_name) VALUES (?, ?, ?) RETURNING *").as(Filename).get(job.id, filename, internal)!;
  } finally { finishInputChange(job.id); }
}
export async function removeUpload(user: CoreIdentity, jobId: unknown, fileId: unknown): Promise<void> {
  const job = ownedJob(user, jobId);
  if (job.status !== "not started") throw new Error("任务已开始，不能移除输入文件。");
  const file = db.query("SELECT * FROM file_names WHERE id = ? AND job_id = ?").as(Filename).get(parseId(fileId), job.id);
  if (!file) throw new Error("找不到文件。");
  inputChanges.set(job.id, (inputChanges.get(job.id) ?? 0) + 1);
  try {
    const ws = await getJobWorkspace(user, job.id);
    const path = join(ws.input, file.input_file_name);
    await assertSafeFile(ws.input, path);
    await unlink(path);
    db.query("DELETE FROM file_names WHERE id = ? AND job_id = ?").run(file.id, job.id);
  } finally { finishInputChange(job.id); }
}
export interface TaskOptions { preset: "small" | "balanced" | "quality"; resolution: "original" | "1080" | "720" | "480"; quality: number }
interface QueueItem { job: Jobs; user: CoreIdentity; target: string; converter: string; options: TaskOptions; controller: AbortController }
const queued: QueueItem[] = [];
const running = new Map<number, AbortController>();
let draining = false;
export function queueJob(user: CoreIdentity, id: unknown, target: string, converter: string, options: TaskOptions): Jobs {
  const job = ownedJob(user, id);
  if (job.status !== "not started") throw new Error("任务已经开始。");
  if (inputChanges.get(job.id)) throw new Error("文件仍在上传或移除，请稍后重试。");
  const files = jobFiles(job.id);
  if (!files.length) throw new Error("请先上传文件。");
  for (const file of files) {
    const ext = normalizeFiletype(extname(file.file_name).slice(1));
    const targets = getPossibleTargets(ext);
    if (!Object.hasOwn(targets, converter) || !targets[converter]?.some((value) => normalizeFiletype(value) === normalizeFiletype(target))) throw new Error("所选格式不支持任务中的全部文件。");
  }
  db.query("UPDATE jobs SET status = 'pending', num_files = ? WHERE id = ?").run(files.length, job.id);
  db.query("UPDATE file_names SET status = 'pending' WHERE job_id = ?").run(job.id);
  queued.push({ job, user, target, converter, options, controller: new AbortController() });
  void drain();
  return ownedJob(user, job.id);
}
async function runTask(item: QueueItem): Promise<void> {
  const { job, user, target, converter, options, controller } = item;
  const files = jobFiles(job.id);
  let success = 0;
  db.query("UPDATE jobs SET status = 'in progress' WHERE id = ?").run(job.id);
  try {
    const workspace = await getJobWorkspace(user, job.id);
    for (const file of files) {
      if (controller.signal.aborted) break;
      const ext = normalizeOutputFiletype(target);
      const output = `${file.id}-${basename(file.file_name, extname(file.file_name))}.${ext}`;
      const path = join(workspace.output, output);
      db.query("UPDATE file_names SET status = 'in progress', output_file_name = ? WHERE id = ?").run(output, file.id);
      try {
        await mainConverter(join(workspace.input, file.input_file_name), normalizeFiletype(extname(file.file_name).slice(1)), target, path, { workspace, signal: controller.signal, options }, converter);
        await assertSafeFile(workspace.output, path);
        if ((await lstat(path)).size <= 0) throw new Error("转换没有生成有效文件。");
        if (controller.signal.aborted) break;
        db.query("UPDATE file_names SET status = 'completed' WHERE id = ?").run(file.id);
        success++;
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 500) : "转换失败。";
        db.query("UPDATE file_names SET status = ?, error = ? WHERE id = ?").run(controller.signal.aborted ? "cancelled" : "failed", message, file.id);
      }
    }
    const status = controller.signal.aborted ? "cancelled" : success === files.length ? "completed" : success ? "partial" : "failed";
    db.query("UPDATE jobs SET status = ? WHERE id = ?").run(status, job.id);
    db.query("UPDATE file_names SET status = ? WHERE job_id = ? AND status IN ('pending', 'in progress')").run(controller.signal.aborted ? "cancelled" : "failed", job.id);
  } catch {
    db.query("UPDATE jobs SET status = ? WHERE id = ?").run(controller.signal.aborted ? "cancelled" : "failed", job.id);
    db.query("UPDATE file_names SET status = 'failed', error = '无法准备任务工作区。' WHERE job_id = ? AND status IN ('pending', 'in progress')").run(job.id);
  }
}
async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (running.size < 2 && queued.length) {
      const item = queued.shift()!;
      if (item.controller.signal.aborted) continue;
      running.set(item.job.id, item.controller);
      void runTask(item).finally(() => { running.delete(item.job.id); void drain(); });
    }
  } finally { draining = false; }
}
export function cancelJob(user: CoreIdentity, id: unknown): void {
  const job = ownedJob(user, id);
  const active = running.get(job.id);
  if (active) { active.abort(); return; }
  const item = queued.find((item) => item.job.id === job.id);
  if (item) item.controller.abort();
  if (!terminalStates.has(job.status)) {
    db.query("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(job.id);
    db.query("UPDATE file_names SET status = 'cancelled' WHERE job_id = ? AND status IN ('pending', 'uploaded')").run(job.id);
  }
}
export async function resultFile(user: CoreIdentity, jobId: unknown, fileId: unknown) {
  const job = ownedJob(user, jobId);
  const file = db.query("SELECT * FROM file_names WHERE id = ? AND job_id = ? AND status = 'completed'").as(Filename).get(parseId(fileId), job.id);
  if (!file) throw new Error("找不到已完成的文件。");
  const ws = await getJobWorkspace(user, job.id);
  const path = join(ws.output, file.output_file_name);
  await assertSafeFile(ws.output, path);
  const info = await lstat(path);
  if (!info.size) throw new Error("转换文件为空。");
  const filename = file.output_file_name.replace(/^\d+-/, "");
  return { job_id: job.id, file_id: file.id, filename, size: info.size, content_type: Bun.file(path).type || "application/octet-stream", path };
}
async function rejectTreeLinks(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error("任务目录包含链接，已拒绝删除。");
  if (info.isDirectory()) for (const name of await readdir(path)) await rejectTreeLinks(join(path, name));
}
export async function removeJob(user: CoreIdentity, id: unknown): Promise<void> {
  const job = ownedJob(user, id);
  if (running.has(job.id) || job.status === "pending" || inputChanges.get(job.id)) throw new Error("请先等待上传结束，或取消任务并等待结束。");
  const ws = await getJobWorkspace(user, job.id);
  await rejectTreeLinks(ws.root);
  await rm(ws.root, { recursive: true });
  db.query("DELETE FROM jobs WHERE id = ? AND user_id = ?").run(job.id, user.id);
}
export function stopAllJobs(): void {
  for (const item of queued) item.controller.abort();
  for (const controller of running.values()) controller.abort();
}
