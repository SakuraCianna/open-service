import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runCommand } from "../services/command";
import { assertSafeDirectory, assertSafeFile, getLibreOfficeIpcDirectory } from "../services/workspace";
import type { ConversionContext } from "./types";

export const properties = { from: { document: ["doc", "docx"] }, to: { document: ["pdf"] } };

export async function convert(
  filePath: string,
  fileType: string,
  convertTo: string,
  targetPath: string,
  ctx: ConversionContext,
): Promise<void> {
  if (!["doc", "docx", "html"].includes(fileType) || !["pdf", "docx"].includes(convertTo)) throw new Error("不支持的文档转换。");
  const profile = await assertSafeDirectory(path.join(ctx.workspace.runtime, "lo-profile"));
  const user = path.join(profile, "user");
  await mkdir(user, { recursive: true, mode: 0o700 });
  await assertSafeDirectory(user);
  const configuration = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop><prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop><prop oor:name="Field" oor:op="fuse"><value>false</value></prop><prop oor:name="Chart" oor:op="fuse"><value>false</value></prop></item>
</oor:items>`;
  const config = path.join(user, "registrymodifications.xcu");
  try { await writeFile(config, configuration, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await assertSafeFile(user, config);
  }
  const outputDirectory = await mkdtemp(path.join(ctx.workspace.runtime, "libreoffice-"));
  const ipcDirectory = await getLibreOfficeIpcDirectory(ctx.workspace);
  const inputFilters: Record<string, string> = { doc: "MS Word 97", docx: "MS Word 2007 XML", html: "HTML (StarWriter)" };
  await runCommand(ctx, "soffice", [
    `-env:UserInstallation=${pathToFileURL(profile).href}`,
    `-env:OSL_SOCKET_PATH=${ipcDirectory}`,
    "--headless", "--nologo", "--nodefault", "--norestore", "--nofirststartwizard",
    `--infilter=${inputFilters[fileType]}`,
    "--convert-to", convertTo === "pdf" ? "pdf:writer_pdf_Export" : "docx:Office Open XML Text", "--outdir", outputDirectory, filePath,
  ]);
  const produced = path.join(outputDirectory, `${path.parse(filePath).name}.${convertTo}`);
  await assertSafeFile(outputDirectory, produced);
  if (!(await lstat(produced)).size) throw new Error("文档转换未生成有效文件。");
  await copyFile(produced, targetPath, constants.COPYFILE_EXCL);
}
