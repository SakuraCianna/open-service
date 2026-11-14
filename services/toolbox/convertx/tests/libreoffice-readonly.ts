import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, lstat, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mainConverter } from "../src/converters/main";
import type { ConversionContext } from "../src/converters/types";
import { createJobWorkspace, getLibreOfficeIpcDirectory } from "../src/services/workspace";

assert.equal(process.getuid?.(), 1000, "Run this regression as UID 1000");
await assert.rejects(access("/tmp", constants.W_OK));
await assert.rejects(access("/var/tmp", constants.W_OK));
const results: Record<string, unknown>[] = [];
const longName = `lo.${"x".repeat(110)}.test`;
let sequence = 910_000_000;
async function context(storageDir: string): Promise<ConversionContext> {
  return {
    workspace: await createJobWorkspace({ id: 901, storageDir }, ++sequence),
    signal: new AbortController().signal,
    options: { preset: "balanced", resolution: "original", quality: 85 },
  };
}

for (const [storageDir, inputType] of [["admin_qq.com", "docx"], [longName, "docx"], [longName, "doc"]] as const) {
  const ctx = await context(storageDir);
  const fixture = inputType === "docx" ? "/fixtures/中文文档.docx" : "/legacy-fixtures/中文文档.doc";
  const source = join(ctx.workspace.input, `source.${inputType}`);
  const output = join(ctx.workspace.output, "converted.pdf");
  await writeFile(source, await readFile(fixture), { flag: "wx" });
  await mainConverter(source, inputType, "pdf", output, ctx, "libreoffice");
  const pdf = await readFile(output);
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(pdf.length > 1000);
  const ipc = await getLibreOfficeIpcDirectory(ctx.workspace);
  assert.equal((await lstat(ipc)).isSymbolicLink(), false);
  assert.ok(ipc.startsWith("/workspace/.ipc/"));
  assert.ok(Buffer.byteLength(ipc + "/OSL_PIPE_1000_SingleOfficeIPC_" + "f".repeat(32)) < 108);
  assert.equal(await readFile(join(ipc, "owner"), "utf8"), ctx.workspace.root);
  results.push({ storageDir, direction: `${inputType}→pdf`, bytes: pdf.length, ipc, home: join(ctx.workspace.runtime, "home"), tmp: join(ctx.workspace.runtime, "tmp") });
}

for (const target of ["docx", "pdf"]) {
  const ctx = await context(longName);
  const source = join(ctx.workspace.input, "source.md");
  const output = join(ctx.workspace.output, `converted.${target}`);
  await writeFile(source, "# 中文 Markdown IPC 回归\n\n| 列一 | 列二 |\n| --- | --- |\n| 中文正文 | 123 |\n", { flag: "wx" });
  await mainConverter(source, "md", target, output, ctx, "pandoc");
  const bytes = await readFile(output);
  assert.equal(bytes.subarray(0, target === "pdf" ? 5 : 2).toString(), target === "pdf" ? "%PDF-" : "PK");
  results.push({ storageDir: longName, direction: `md→${target}`, bytes: bytes.length });
}

const owned = await context("ipc.owner.test");
const first = await getLibreOfficeIpcDirectory(owned.workspace);
const other = await createJobWorkspace({ id: 902, storageDir: "ipc.other.test" }, sequence);
await assert.rejects(getLibreOfficeIpcDirectory(other), /归属不匹配/);
const linked = await context("ipc.link.test");
await symlink(owned.workspace.runtime, `/workspace/.ipc/${sequence}`);
await assert.rejects(getLibreOfficeIpcDirectory(linked.workspace), /链接/);
await assert.rejects(getLibreOfficeIpcDirectory({ ...owned.workspace, root: "/etc" }), /归属/);
assert.ok((await lstat(first)).isDirectory());
results.push({ boundaries: ["owner mismatch rejected", "symlink rejected", "escape rejected"] });
console.log(JSON.stringify({ success: true, uid: process.getuid?.(), readonlyRoot: true, conversions: 5, boundaryChecks: 3, results }, null, 2));
