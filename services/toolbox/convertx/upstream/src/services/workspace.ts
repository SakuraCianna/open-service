import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { isSafeStorageDir, type CoreIdentity } from "./user";

export interface JobWorkspace {
  root: string;
  input: string;
  output: string;
  runtime: string;
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function safeChild(base: string, filename: string): string {
  if (
    !filename || filename === "." || filename === ".." ||
    /[\\/:\x00-\x1f\x7f]/.test(filename) ||
    path.isAbsolute(filename) || Buffer.byteLength(filename, "utf8") > 255
  ) throw new Error("文件名无效。");
  return path.join(path.resolve(base), filename);
}

function within(base: string, candidate: string): string {
  const resolvedBase = path.resolve(base);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedBase, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("文件路径超出任务目录。");
  }
  return resolved;
}

// Check every ancestor, including the workspace mount itself, before using a path.
export async function assertSafeDirectory(directory: string): Promise<string> {
  const resolved = path.resolve(directory);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("任务目录无效或包含链接。");
  }
  return resolved;
}

async function ensureDirectory(directory: string): Promise<void> {
  const resolved = path.resolve(directory);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try { await mkdir(current, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("任务目录无效或包含链接。");
  }
}

export async function assertSafeFile(base: string, candidate: string): Promise<string> {
  const resolved = within(base, candidate);
  await assertSafeDirectory(path.dirname(resolved));
  const stat = await lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new Error("文件无效或包含链接。");
  return resolved;
}

export async function assertSafeOutput(base: string, candidate: string): Promise<string> {
  const resolved = within(base, candidate);
  await assertSafeDirectory(base);
  await assertSafeDirectory(path.dirname(resolved));
  try { await lstat(resolved); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolved;
    throw error;
  }
  throw new Error("输出文件已存在，请使用新的文件名。");
}

function workspaceFor(identity: CoreIdentity, jobId: string | number): JobWorkspace {
  const id = String(jobId);
  if (!Number.isSafeInteger(identity.id) || identity.id <= 0 || !isSafeStorageDir(identity.storageDir) || !identifier.test(id)) {
    throw new Error("任务身份无效。");
  }
  const root = path.join(path.resolve(process.env.WORKSPACE_ROOT ?? "/workspace"), "users", identity.storageDir, "jobs", id);
  return { root, input: path.join(root, "input"), output: path.join(root, "output"), runtime: path.join(root, "runtime") };
}

export async function createJobWorkspace(identity: CoreIdentity, jobId: string | number): Promise<JobWorkspace> {
  const workspace = workspaceFor(identity, jobId);
  for (const directory of [workspace.root, workspace.input, workspace.output, workspace.runtime]) await ensureDirectory(directory);
  for (const name of ["home", "tmp", "cache", "config", "data", "run", "work", "lo-profile", "magick"]) {
    await ensureDirectory(safeChild(workspace.runtime, name));
  }
  return workspace;
}

export async function getJobWorkspace(identity: CoreIdentity, jobId: string | number): Promise<JobWorkspace> {
  const workspace = workspaceFor(identity, jobId);
  for (const directory of [workspace.root, workspace.input, workspace.output, workspace.runtime]) await assertSafeDirectory(directory);
  return workspace;
}

export async function getLibreOfficeIpcDirectory(workspace: JobWorkspace): Promise<string> {
  const mount = path.resolve(process.env.WORKSPACE_ROOT ?? "/workspace");
  const root = path.resolve(workspace.root);
  const parts = path.relative(mount, root).split(path.sep);
  const [users, storageDir, jobs, jobId] = parts;
  if (parts.length !== 4 || users !== "users" || jobs !== "jobs" || !storageDir || !isSafeStorageDir(storageDir) ||
      !jobId || !/^[1-9]\d*$/.test(jobId) || !Number.isSafeInteger(Number(jobId))) throw new Error("任务 IPC 归属无效。");
  await assertSafeDirectory(root);
  const directory = path.join(mount, ".ipc", jobId);
  // LibreOffice's AF_UNIX name adds its UID and a profile hash; keep it short.
  const socketName = `/OSL_PIPE_${process.getuid?.() ?? 1000}_SingleOfficeIPC_${"f".repeat(32)}`;
  if (Buffer.byteLength(directory + socketName) >= 108) throw new Error("工作区根目录过长，无法创建文档 IPC。");
  await ensureDirectory(directory);
  const owner = safeChild(directory, "owner");
  try { await writeFile(owner, root, { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await assertSafeFile(directory, owner);
  if (await readFile(owner, "utf8") !== root) throw new Error("任务 IPC 归属不匹配。");
  return directory;
}
