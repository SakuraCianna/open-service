import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp } from "node:fs/promises";
import path from "node:path";

import { cancellationError, runCommand } from "../services/command";
import { assertSafeDirectory, assertSafeFile, assertSafeOutput } from "../services/workspace";
import { convert as ffmpeg, properties as ffmpegProperties } from "./ffmpeg";
import { convert as imagemagick, properties as imagemagickProperties } from "./imagemagick";
import { convert as libreoffice, properties as libreofficeProperties } from "./libreoffice";
import { convert as markitdown, properties as markitdownProperties } from "./markitdown";
import { convert as pandoc, properties as pandocProperties } from "./pandoc";
import type { ConversionContext, TaskConverter } from "./types";

type Properties = { from: Record<string, string[]>; to: Record<string, string[]> };
const engines: Record<string, { properties: Properties; converter: TaskConverter }> = {
  libreoffice: { properties: libreofficeProperties, converter: libreoffice },
  pandoc: { properties: pandocProperties, converter: pandoc },
  markitDown: { properties: markitdownProperties, converter: markitdown },
  imagemagick: { properties: imagemagickProperties, converter: imagemagick },
  ffmpeg: { properties: ffmpegProperties, converter: ffmpeg },
};

function normalize(format: string): string {
  const lower = format.toLowerCase();
  if (lower === "jpg" || lower === "jfif") return "jpeg";
  if (lower === "markdown") return "md";
  return lower;
}

function supports(properties: Properties, input: string, output: string): boolean {
  return Object.keys(properties.from).some((group) =>
    properties.from[group]?.includes(input) && properties.to[group]?.includes(output));
}

function validateContext(ctx: ConversionContext): void {
  if (!ctx?.workspace || !ctx.signal || !ctx.options) throw new Error("缺少任务上下文。");
  const { preset, resolution, quality } = ctx.options;
  if (!["small", "balanced", "quality"].includes(preset) ||
      !["original", "1080", "720", "480"].includes(resolution) ||
      !Number.isInteger(quality) || quality < 1 || quality > 100) throw new Error("压缩选项无效。");
  const root = path.resolve(ctx.workspace.root);
  for (const name of ["input", "output", "runtime"] as const) {
    if (path.resolve(ctx.workspace[name]) !== path.join(root, name)) throw new Error("任务工作区无效。");
  }
}

export async function mainConverter(
  inputFilePath: string,
  fileTypeOriginal: string,
  convertToOriginal: string,
  targetPath: string,
  ctx: ConversionContext,
  converterName?: string,
): Promise<string> {
  validateContext(ctx);
  if (ctx.signal.aborted) throw cancellationError();
  const fileType = normalize(fileTypeOriginal);
  const convertTo = normalize(convertToOriginal);
  const selected = converterName ? (Object.hasOwn(engines, converterName) ? engines[converterName] : undefined) :
    Object.values(engines).find((engine) => supports(engine.properties, fileType, convertTo));
  if (!selected || !supports(selected.properties, fileType, convertTo)) throw new Error("暂不支持此格式转换。");
  const source = await assertSafeFile(ctx.workspace.input, inputFilePath);
  const sourceStat = await lstat(source);
  if (sourceStat.size === 0) throw new Error("输入文件为空。");
  const target = await assertSafeOutput(ctx.workspace.output, targetPath);
  await assertSafeDirectory(ctx.workspace.runtime);
  if (fileType === "docx") await runCommand(ctx, "python3", ["/app/scripts/archive-check.py", source]);
  const staging = await mkdtemp(path.join(ctx.workspace.runtime, "conversion-"));
  const stagedOutput = path.join(staging, `result.${convertTo === "jpeg" ? "jpg" : convertTo}`);
  await selected.converter(source, fileType, convertTo, stagedOutput, ctx);
  if (ctx.signal.aborted) throw cancellationError();
  const output = await assertSafeFile(staging, stagedOutput);
  if ((await lstat(output)).size === 0) throw new Error("转换未生成有效文件。");
  // Exclusive creation preserves both existing results and a concurrent caller's output.
  await assertSafeOutput(ctx.workspace.output, target);
  await copyFile(output, target, constants.COPYFILE_EXCL);
  await assertSafeFile(ctx.workspace.output, target);
  return "Done";
}

export const getPossibleTargets = (from: string): Record<string, string[]> => {
  const input = normalize(from);
  const targets: Record<string, string[]> = {};
  for (const [name, engine] of Object.entries(engines)) {
    const outputs = new Set<string>();
    for (const [group, formats] of Object.entries(engine.properties.from)) {
      if (formats.includes(input)) for (const format of engine.properties.to[group] ?? []) outputs.add(format);
    }
    if (outputs.size) targets[name] = [...outputs];
  }
  return targets;
};

export const getAllTargets = (): Record<string, string[]> => Object.fromEntries(
  Object.entries(engines).map(([name, engine]) => [name, [...new Set(Object.values(engine.properties.to).flat())]]),
);

export const getAllInputs = (converter: string): string[] => {
  const engine = engines[converter];
  return engine ? [...new Set(Object.values(engine.properties.from).flat())] : [];
};
