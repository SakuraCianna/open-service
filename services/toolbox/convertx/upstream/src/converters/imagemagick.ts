import { writeFile } from "node:fs/promises";
import path from "node:path";

import { runCommand } from "../services/command";
import { assertSafeDirectory, assertSafeFile } from "../services/workspace";
import type { ConversionContext } from "./types";

export const properties = { from: { image: ["jpeg", "png", "webp"] }, to: { image: ["jpeg", "png", "webp"] } };

export async function convert(
  filePath: string,
  fileType: string,
  convertTo: string,
  targetPath: string,
  ctx: ConversionContext,
): Promise<void> {
  if (!properties.from.image.includes(fileType) || !properties.to.image.includes(convertTo)) throw new Error("不支持的图片转换。");
  const config = await assertSafeDirectory(path.join(ctx.workspace.runtime, "magick"));
  const policy = path.join(config, "policy.xml");
  try {
    await writeFile(policy, `<?xml version="1.0" encoding="UTF-8"?>
<policymap>
  <policy domain="delegate" rights="none" pattern="*"/>
  <policy domain="filter" rights="none" pattern="*"/>
  <policy domain="coder" rights="none" pattern="*"/>
  <policy domain="coder" rights="read|write" pattern="{JPEG,PNG,WEBP}"/>
  <policy domain="module" rights="none" pattern="*"/>
  <policy domain="module" rights="read|write" pattern="{JPEG,PNG,WEBP}"/>
  <policy domain="path" rights="none" pattern="@*"/>
  <policy domain="resource" name="memory" value="128MiB"/>
  <policy domain="resource" name="map" value="256MiB"/>
  <policy domain="resource" name="disk" value="512MiB"/>
  <policy domain="resource" name="width" value="8192"/>
  <policy domain="resource" name="height" value="8192"/>
  <policy domain="resource" name="area" value="64MP"/>
  <policy domain="resource" name="list-length" value="8"/>
  <policy domain="resource" name="time" value="120"/>
  <policy domain="resource" name="thread" value="1"/>
</policymap>`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await assertSafeFile(config, policy);
  }
  const coders: Record<string, string> = { jpeg: "JPEG", png: "PNG", webp: "WEBP" };
  const args = ["-limit", "thread", "1", "-limit", "time", "120", `${coders[fileType]}:${filePath}[0]`, "-auto-orient", "-strip"];
  const sizes: Record<string, string> = { "1080": "1920x1080>", "720": "1280x720>", "480": "854x480>" };
  const size = sizes[ctx.options.resolution];
  if (size) args.push("-resize", size);
  if (convertTo === "jpeg") args.push("-background", "white", "-alpha", "remove", "-alpha", "off");
  const adjustment = { small: -15, balanced: 0, quality: 10 }[ctx.options.preset];
  args.push("-quality", String(Math.max(1, Math.min(100, ctx.options.quality + adjustment))));
  if (convertTo === "png") args.push("-define", "png:compression-level=9");
  args.push(`${coders[convertTo]}:${targetPath}`);
  await runCommand(ctx, "convert", args);
}
