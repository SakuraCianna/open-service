import type { ChildProcess, ExecFileOptions } from "child_process";
import type { JobWorkspace } from "../services/workspace";

export interface ConversionOptions {
  preset: "small" | "balanced" | "quality";
  resolution: "original" | "1080" | "720" | "480";
  quality: number;
}

export interface ConversionContext {
  workspace: JobWorkspace;
  signal: AbortSignal;
  options: ConversionOptions;
}

export type TaskConverter = (
  filePath: string,
  fileType: string,
  convertTo: string,
  targetPath: string,
  context: ConversionContext,
) => Promise<void>;

export type ExecFileFn = (
  cmd: string,
  args: string[],
  callback: (err: Error | null, stdout: string, stderr: string) => void,
  options?: ExecFileOptions,
) => ChildProcess | void;

export type ConvertFnWithExecFile = (
  filePath: string,
  fileType: string,
  convertTo: string,
  targetPath: string,
  options: unknown,
  execFileOverride?: ExecFileFn,
) => Promise<string>;
