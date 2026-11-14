import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { link, lstat, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { mainConverter } from "../src/converters/main";
import type { ConversionContext } from "../src/converters/types";
import { runCommand } from "../src/services/command";
import { assertSafeFile, createJobWorkspace, getJobWorkspace, safeChild } from "../src/services/workspace";

// Separate from the HTTP suite's identities, including when both files run together.
const identity = { id: 703, storageDir: `runtime-boundaries-${randomUUID()}` };
let sequence = 0;
async function context(): Promise<ConversionContext> {
  return {
    workspace: await createJobWorkspace(identity, 900_000_000 + ++sequence),
    signal: new AbortController().signal,
    options: { preset: "balanced", resolution: "original", quality: 80 },
  };
}

async function fixture(args: string[]): Promise<void> {
  const process = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  if (code !== 0) throw new Error(`Fixture failed (${code}): ${stderr}`);
}

async function waitForFile(filename: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await lstat(filename).catch(() => null)) return;
    await Bun.sleep(20);
  }
  throw new Error("Test child did not become ready");
}

describe("runtime process and workspace boundaries", () => {
  test("concurrent commands use distinct HOME, TMP, XDG and cwd without inherited options", async () => {
    const a = await context();
    const b = await context();
    const inherited = { ffmpeg: process.env.FFMPEG_OUTPUT_ARGS, secret: process.env.CONVERTX_TEST_FOREIGN_SECRET };
    process.env.FFMPEG_OUTPUT_ARGS = "must-not-leak";
    process.env.CONVERTX_TEST_FOREIGN_SECRET = "must-not-leak";
    try {
      const code = 'import json,os;open("environment.json","w").write(json.dumps(dict(os.environ)));open("cwd.txt","w").write(os.getcwd())';
      await Promise.all([runCommand(a, "python3", ["-c", code]), runCommand(b, "python3", ["-c", code])]);
      for (const ctx of [a, b]) {
        const runtime = ctx.workspace.runtime;
        const environment = JSON.parse(await readFile(join(runtime, "work/environment.json"), "utf8"));
        expect(environment.HOME).toBe(join(runtime, "home"));
        expect(environment.TMPDIR).toBe(join(runtime, "tmp"));
        expect(environment.TMP).toBe(join(runtime, "tmp"));
        expect(environment.XDG_CONFIG_HOME).toBe(join(runtime, "config"));
        expect(environment.XDG_CACHE_HOME).toBe(join(runtime, "cache"));
        expect(environment.XDG_DATA_HOME).toBe(join(runtime, "data"));
        expect(environment.XDG_RUNTIME_DIR).toBe(join(runtime, "run"));
        expect(environment.FFMPEG_OUTPUT_ARGS).toBeUndefined();
        expect(environment.CONVERTX_TEST_FOREIGN_SECRET).toBeUndefined();
        expect(await readFile(join(runtime, "work/cwd.txt"), "utf8")).toBe(join(runtime, "work"));
      }
    } finally {
      if (inherited.ffmpeg === undefined) delete process.env.FFMPEG_OUTPUT_ARGS;
      else process.env.FFMPEG_OUTPUT_ARGS = inherited.ffmpeg;
      if (inherited.secret === undefined) delete process.env.CONVERTX_TEST_FOREIGN_SECRET;
      else process.env.CONVERTX_TEST_FOREIGN_SECRET = inherited.secret;
    }
  });

  test("cancellation SIGKILLs a SIGTERM-ignoring grandchild and leaves another task running", async () => {
    const a = await context();
    const b = await context();
    const controller = new AbortController();
    const ready = join(a.workspace.runtime, "grandchild-ready");
    const unexpected = join(a.workspace.runtime, "unexpected-survivor");
    const childCode = `import signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);open(${JSON.stringify(ready)},"w").write("ready");time.sleep(7);open(${JSON.stringify(unexpected)},"w").write("survived")`;
    const parentCode = `import subprocess,time;subprocess.Popen(["/usr/bin/python3","-c",${JSON.stringify(childCode)}]);time.sleep(30)`;
    const doomed = runCommand({ ...a, signal: controller.signal }, "python3", ["-c", parentCode]);
    // Attach rejection handling before aborting, so Bun never sees an unhandled rejection.
    const outcome = doomed.then(() => null, (error: Error) => error);
    const survivor = runCommand(b, "python3", ["-c", 'import time;time.sleep(1);open("survivor.txt","w").write("ok")']);
    await waitForFile(ready);
    const start = Date.now();
    controller.abort();
    const error = await outcome;
    expect(error?.name).toBe("AbortError");
    // Its inherited stderr keeps the process group open until the 2s escalation.
    expect(Date.now() - start).toBeGreaterThanOrEqual(1500);
    expect(Date.now() - start).toBeLessThan(6000);
    await survivor;
    expect(await lstat(unexpected).catch(() => null)).toBeNull();
    expect(await readFile(join(b.workspace.runtime, "work/survivor.txt"), "utf8")).toBe("ok");
  }, 15000);

  test("an already cancelled task never starts its command", async () => {
    const ctx = await context();
    const controller = new AbortController();
    controller.abort();
    await expect(runCommand({ ...ctx, signal: controller.signal }, "python3", ["-c", 'raise Exception("must not execute")'])).rejects.toMatchObject({ name: "AbortError" });
  });

  test("hard links are rejected", async () => {
    const ctx = await context();
    const original = join(ctx.workspace.input, "original.md");
    const duplicate = join(ctx.workspace.input, "linked.md");
    await writeFile(original, "sample");
    await link(original, duplicate);
    await expect(assertSafeFile(ctx.workspace.input, duplicate)).rejects.toThrow("链接");
  });

  test("symlink ancestors, absolute filenames and traversal are rejected", async () => {
    const ctx = await context();
    await symlink("/tmp", join(ctx.workspace.output, "linked"));
    await expect(assertSafeFile(ctx.workspace.output, join(ctx.workspace.output, "linked/file"))).rejects.toThrow("链接");
    expect(() => safeChild(ctx.workspace.input, "/etc/passwd")).toThrow();
    expect(() => safeChild(ctx.workspace.input, "../outside")).toThrow();
    await expect(getJobWorkspace({ ...identity, storageDir: "../outside" }, 1)).rejects.toThrow();
  });

  test("existing output remains unchanged", async () => {
    const ctx = await context();
    const source = join(ctx.workspace.input, "source.md");
    const output = join(ctx.workspace.output, "existing.pdf");
    await writeFile(source, "# input");
    await writeFile(output, "preserve-existing-content");
    await expect(mainConverter(source, "md", "pdf", output, ctx)).rejects.toThrow("已存在");
    expect(await readFile(output, "utf8")).toBe("preserve-existing-content");
  });

  test("unsupported engines are not executable through discovery overrides", async () => {
    const ctx = await context();
    const source = join(ctx.workspace.input, "source.md");
    await writeFile(source, "# input");
    for (const engine of ["calibre", "__proto__", "constructor"]) {
      await expect(mainConverter(source, "md", "pdf", join(ctx.workspace.output, `${engine}.pdf`), ctx, engine)).rejects.toThrow("暂不支持");
    }
  });
});

describe("DOCX archive boundaries", () => {
  const members = [
    ["path traversal", 'z.writestr("../escape","x")', "unsafe member path"],
    ["symlink", 'i=zipfile.ZipInfo("word/link");i.create_system=3;i.external_attr=0o120777<<16;z.writestr(i,"/etc/passwd")', "link or special file"],
    ["compression bomb", 'z.writestr("word/bomb.xml","x"*3000000,compress_type=zipfile.ZIP_DEFLATED)', "compression ratio"],
    ["external file resource", 'z.writestr("word/_rels/document.xml.rels",\'<Relationships><Relationship TargetMode="External" Target="file:///etc/passwd"/></Relationships>\')', "external resource"],
    ["percent encoded escape", 'z.writestr("word/_rels/document.xml.rels",\'<Relationships><Relationship Target="%2e%2e/%2e%2e/etc/passwd"/></Relationships>\')', "escapes its package"],
    ["percent encoded absolute path", 'z.writestr("word/_rels/document.xml.rels",\'<Relationships><Relationship Target="%2fetc/passwd"/></Relationships>\')', "unsafe relationship target"],
    ["embedded binary", 'z.writestr("word/embeddings/program.bin","x")', "embedded programs"],
    ["XML entity", 'z.writestr("word/settings.xml",\'<!DOCTYPE x [<!ENTITY hidden SYSTEM "file:///etc/passwd">]><x>&hidden;</x>\')', "XML entities"],
  ] as const;
  for (const [name, payload, expected] of members) {
    test(`rejects ${name} before conversion`, async () => {
      const ctx = await context();
      const source = join(ctx.workspace.input, "unsafe.docx");
      const output = join(ctx.workspace.output, "unsafe.pdf");
      await fixture(["/usr/bin/python3", "-c", 'import zipfile,sys;z=zipfile.ZipFile(sys.argv[1],"w");z.writestr("[Content_Types].xml","<Types/>");z.writestr("word/document.xml","<document/>");' + payload, source]);
      await expect(mainConverter(source, "docx", "pdf", output, ctx)).rejects.toThrow(expected);
      expect(await lstat(output).catch(() => null)).toBeNull();
    });
  }
});

describe("document content regression", () => {
  test("GFM Chinese tables render as Word tables and file image resources are not loaded", async () => {
    const ctx = await context();
    const markdown = join(ctx.workspace.input, "table.md");
    const word = join(ctx.workspace.output, "table.docx");
    await writeFile(markdown, '# 中文表格\n\n| 列一 | 列二 |\n| --- | --- |\n| 中文内容 | 123 |\n\n<script>unsafe</script>\n\n![敏感文件](file:///etc/passwd)');
    await mainConverter(markdown, "md", "docx", word, ctx);
    await fixture(["/usr/bin/python3", "-c", 'import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);d=z.read("word/document.xml");assert b"<w:tbl>" in d;assert "中文内容".encode() in d;assert b"root:" not in d;assert not any("media/" in n for n in z.namelist())', word]);
    const uploaded = join(ctx.workspace.input, "table.docx");
    await writeFile(uploaded, await readFile(word));
    const output = join(ctx.workspace.output, "roundtrip.md");
    await mainConverter(uploaded, "docx", "md", output, ctx);
    expect(await readFile(output, "utf8")).toContain("中文内容");
    await mainConverter(markdown, "md", "pdf", join(ctx.workspace.output, "table.pdf"), ctx);
  }, 30000);
});
