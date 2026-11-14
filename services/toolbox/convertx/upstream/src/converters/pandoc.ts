import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { runCommand } from "../services/command";
import { convert as convertPdf } from "./libreoffice";
import type { ConversionContext } from "./types";

export const properties = {
  from: { word: ["docx"], markdown: ["md"] },
  to: { word: ["md"], markdown: ["docx", "pdf"] },
};

export async function convert(
  filePath: string,
  fileType: string,
  convertTo: string,
  targetPath: string,
  ctx: ConversionContext,
): Promise<void> {
  if (!((fileType === "docx" && convertTo === "md") || (fileType === "md" && ["docx", "pdf"].includes(convertTo)))) {
    throw new Error("不支持的 Markdown 转换。");
  }
  const renderDocument = fileType === "md";
  const output = renderDocument ? path.join(path.dirname(targetPath), "document.html") : targetPath;
  await runCommand(ctx, "pandoc", [
    "+RTS", "-M512M", "-RTS", "--sandbox",
    "--from", fileType === "md" ? "gfm-raw_html" : "docx",
    "--to", renderDocument ? "html5" : "gfm-raw_html",
    ...(renderDocument ? ["--standalone", "--metadata=pagetitle:文档转换"] : []),
    "--output", output, filePath,
  ]);
  if (renderDocument) {
    // Raw HTML is disabled in the reader. Remove generated resource references
    // before LibreOffice loads the HTML, as its IO is outside Pandoc's sandbox.
    const html = await readFile(output, "utf8");
    const safeHtml = html.replace(/<img\b[^>]*>/gi, "").replace(/<a\b[^>]*>/gi, "<a>");
    await writeFile(output, safeHtml, { flag: "w", mode: 0o600 });
    await convertPdf(output, "html", convertTo, targetPath, ctx);
  }
}
