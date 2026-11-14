import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createApp } from "../src/index";
import { resultFile } from "../src/services/jobs";
import { isSafeStorageDir, readCoreIdentity } from "../src/services/user";
import { createJobWorkspace, getJobWorkspace } from "../src/services/workspace";

const app = createApp();
let base: string;
beforeAll(() => {
  app.listen(0);
  base = `http://127.0.0.1:${app.server!.port}/toolbox/convert`;
});
afterAll(async () => { await app.stop(); });

function waveSample(): Uint8Array {
  const samples = 800;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => bytes.set(new TextEncoder().encode(value), offset);
  text(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); text(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, Math.round(Math.sin(i * Math.PI / 8) * 1000), true);
  return bytes;
}

for (const [offset, storageDir] of ["admin_qq.com", "754515922_qq.com"].entries()) {
  test(`real HTTP upload, conversion and download preserve ${storageDir}`, async () => {
    const identity = { id: 810 + offset, storageDir };
    const headers = { "x-open-service-user-id": String(identity.id), "x-open-service-storage-dir": storageDir };
    expect(readCoreIdentity(new Request(base, { headers }))).toEqual(identity);
    const page = await fetch(`${base}/`, { headers });
    expect(page.status).toBe(200);
    const jobId = Number((await page.text()).match(/name="job_id"[^>]*value="(\d+)"/)?.[1]);
    expect(jobId).toBeGreaterThan(0);
    const form = new FormData();
    const sample = waveSample();
    form.append("job_id", String(jobId)); form.append("file", new File([sample], "点号目录.wav"));
    const uploaded = await fetch(`${base}/upload`, { method: "POST", headers, body: form });
    expect(uploaded.status).toBe(200);
    const fileId = (await uploaded.json()).files[0].id;
    const workspace = await getJobWorkspace(identity, jobId);
    expect(workspace.root).toBe(`/workspace/users/${storageDir}/jobs/${jobId}`);
    const conversion = await fetch(`${base}/convert`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ job_id: String(jobId), convert_to: "flac,ffmpeg" }),
    });
    expect(conversion.status).toBe(202);
    let completed = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const progress = await fetch(`${base}/api/jobs/${jobId}`, { headers });
      const job = await progress.json();
      if (job.status === "completed") { completed = true; break; }
      if (["failed", "partial", "cancelled", "interrupted"].includes(job.status)) throw new Error(JSON.stringify(job));
      await Bun.sleep(25);
    }
    expect(completed).toBe(true);
    const metadata = await fetch(`${base}/api/jobs/${jobId}/files/${fileId}`, { headers });
    expect(metadata.status).toBe(200);
    const info = await metadata.json();
    expect(info.filename).toBe("点号目录.flac"); expect(info.size).toBeGreaterThan(0); expect(info.path).toBeUndefined();
    const result = await resultFile(identity, jobId, fileId);
    expect(result.path.startsWith(`${workspace.output}/`)).toBe(true);
    expect((await readFile(result.path)).subarray(0, 4).toString()).toBe("fLaC");
    const download = await fetch(`${base}/api/jobs/${jobId}/files/${fileId}/download`, { headers });
    expect(download.status).toBe(200); expect((await download.arrayBuffer()).byteLength).toBe(info.size);
    const otherHeaders = { ...headers, "x-open-service-storage-dir": storageDir.replaceAll(".", "_") };
    expect((await fetch(`${base}/api/jobs/${jobId}/files/${fileId}`, { headers: otherHeaders })).status).toBe(404);
  }, 15000);

  test(`runtime workspace keeps the exact dotted name ${storageDir}`, async () => {
    const identity = { id: 820 + offset, storageDir };
    const workspace = await createJobWorkspace(identity, 9001);
    expect(workspace.root).toBe(`/workspace/users/${storageDir}/jobs/9001`);
    await writeFile(join(workspace.input, "directory.txt"), storageDir, { flag: "wx" });
    const reopened = await getJobWorkspace(identity, 9001);
    expect(await readFile(join(reopened.input, "directory.txt"), "utf8")).toBe(storageDir);
    await expect(getJobWorkspace(identity, "9.1")).rejects.toThrow();
  });
}

test("directory traversal and control characters remain invalid", async () => {
  for (const storageDir of ["", ".", "..", "../user", "user/child", "user\\child", "C:user", "user\0bad", "user\nbad", "user\u007fbad"]) {
    expect(isSafeStorageDir(storageDir)).toBe(false);
    await expect(createJobWorkspace({ id: 830, storageDir }, 9001)).rejects.toThrow();
  }
  for (const storageDir of [".", "..", "user/child", "user\\child", "C:user"]) {
    expect(readCoreIdentity(new Request(base, { headers: { "x-open-service-user-id": "830", "x-open-service-storage-dir": storageDir } }))).toBeNull();
  }
});
