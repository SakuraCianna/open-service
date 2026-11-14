import { spawn } from "node:child_process";
import path from "node:path";

import type { ConversionContext } from "../converters/types";
import { assertSafeDirectory } from "./workspace";

const commands: Record<string, string> = {
  // The oosplash launcher hardcodes /tmp; the binary supports OSL_SOCKET_PATH.
  soffice: "/usr/lib/libreoffice/program/soffice.bin",
  pandoc: "/usr/bin/pandoc",
  markitdown: "/opt/markitdown/bin/markitdown",
  ffmpeg: "/usr/bin/ffmpeg",
  convert: "/usr/bin/convert",
  python3: "/usr/bin/python3",
};

export function cancellationError(): Error {
  const error = new Error("任务已取消。");
  error.name = "AbortError";
  return error;
}

export async function runCommand(ctx: ConversionContext, command: string, args: string[]): Promise<void> {
  return runCommandAttempt(ctx, command, args, true);
}

async function runCommandAttempt(ctx: ConversionContext, command: string, args: string[], allowOfficeRestart: boolean): Promise<void> {
  if (process.platform !== "linux") throw new Error("转换程序仅可在 Linux 容器内运行。");
  const executable = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!executable || !Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("转换命令无效。");
  }
  if (ctx.signal.aborted) throw cancellationError();
  const runtime = await assertSafeDirectory(ctx.workspace.runtime);
  const dirs: Record<string, string> = {};
  for (const name of ["home", "tmp", "cache", "config", "data", "run", "work", "magick"]) {
    dirs[name] = await assertSafeDirectory(path.join(runtime, name));
  }
  return new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: dirs.work!,
      detached: true,
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        PATH: "/opt/markitdown/bin:/usr/local/bin:/usr/bin:/bin",
        LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "UTC",
        HOME: dirs.home!, TMPDIR: dirs.tmp!, TMP: dirs.tmp!, TEMP: dirs.tmp!,
        XDG_CACHE_HOME: dirs.cache!, XDG_CONFIG_HOME: dirs.config!, XDG_DATA_HOME: dirs.data!, XDG_RUNTIME_DIR: dirs.run!,
        MAGICK_CONFIGURE_PATH: dirs.magick!, MAGICK_TEMPORARY_PATH: dirs.tmp!,
        OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", PYTHONNOUSERSITE: "1", PYTHONPYCACHEPREFIX: dirs.cache!,
      },
    });
    let stderr = "";
    let reason: Error | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const killGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal); }
    };
    const stop = (error: Error) => {
      if (reason) return;
      reason = error;
      killGroup("SIGTERM");
      escalation = setTimeout(() => killGroup("SIGKILL"), 2000);
    };
    const abort = () => stop(cancellationError());
    ctx.signal.addEventListener("abort", abort, { once: true });
    if (ctx.signal.aborted) abort();
    const timeout = setTimeout(() => stop(new Error("转换超时，请缩小文件后重试。")), 15 * 60 * 1000);
    const cleanup = () => {
      clearTimeout(timeout);
      if (escalation) clearTimeout(escalation);
      ctx.signal.removeEventListener("abort", abort);
      if (reason) killGroup("SIGKILL");
    };
    child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString("utf8")).slice(-8192); });
    child.once("error", (error) => { cleanup(); reject(reason ?? error); });
    child.once("close", (code, signal) => {
      cleanup();
      if (reason) return reject(reason);
      // Direct soffice.bin requests a normal restart after initializing a profile.
      if (command === "soffice" && code === 81 && allowOfficeRestart) {
        void runCommandAttempt(ctx, command, args, false).then(resolve, reject);
        return;
      }
      if (code !== 0) {
        const detail = stderr.replaceAll(ctx.workspace.root, "[任务目录]").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim().slice(-1500);
        return reject(new Error(`${command} 转换失败（${code ?? signal ?? "unknown"}）。${detail ? ` ${detail}` : ""}`));
      }
      resolve();
    });
  });
}
