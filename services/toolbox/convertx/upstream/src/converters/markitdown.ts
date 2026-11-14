import { runCommand } from "../services/command";
import type { ConversionContext } from "./types";

export const properties = { from: { document: ["pdf"] }, to: { document: ["md"] } };

export async function convert(
  filePath: string,
  fileType: string,
  convertTo: string,
  targetPath: string,
  ctx: ConversionContext,
): Promise<void> {
  if (fileType !== "pdf" || convertTo !== "md") throw new Error("不支持的 PDF 转换。");
  await runCommand(ctx, "markitdown", [filePath, "--extension", ".pdf", "--output", targetPath]);
}