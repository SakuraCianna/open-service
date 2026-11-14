import { runCommand } from "../services/command";
import type { ConversionContext } from "./types";

export const properties = {
  from: { video: ["mp4"], audio: ["wav", "mp3", "flac", "m4a"] },
  to: { video: ["mp4"], audio: ["wav", "mp3", "flac", "m4a"] },
};

export async function convert(
  filePath: string,
  fileType: string,
  convertTo: string,
  targetPath: string,
  ctx: ConversionContext,
): Promise<void> {
  const demuxers: Record<string, string> = { mp4: "mov", m4a: "mov", wav: "wav", mp3: "mp3", flac: "flac" };
  const demuxer = demuxers[fileType];
  const video = fileType === "mp4" && convertTo === "mp4";
  if (!demuxer || (!video && (!properties.from.audio.includes(fileType) || !properties.to.audio.includes(convertTo)))) {
    throw new Error("不支持的音视频转换。");
  }
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-n",
    "-protocol_whitelist", "file,pipe", "-f", demuxer,
    ...(demuxer === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : []),
    "-threads", "1", "-i", filePath, "-map_metadata", "-1", "-map_chapters", "-1", "-sn", "-dn",
  ];
  const bitrate = { small: "96k", balanced: "128k", quality: "192k" }[ctx.options.preset];
  if (video) {
    const resolution = ctx.options.resolution;
    const sizes: Record<string, [number, number]> = { "1080": [1920, 1080], "720": [1280, 720], "480": [854, 480] };
    let scale = "scale=trunc(iw/2)*2:trunc(ih/2)*2";
    const size = sizes[resolution];
    if (size) scale = `scale=w=min(iw\\,${size[0]}):h=min(ih\\,${size[1]}):force_original_aspect_ratio=decrease:force_divisible_by=2`;
    args.push(
      "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "medium",
      "-crf", String({ small: 30, balanced: 24, quality: 20 }[ctx.options.preset]),
      "-pix_fmt", "yuv420p", "-vf", scale, "-c:a", "aac", "-b:a", bitrate,
      "-movflags", "+faststart", "-threads", "1", "-f", "mp4",
    );
  } else {
    args.push("-map", "0:a:0", "-vn", "-threads", "1");
    if (convertTo === "wav") args.push("-c:a", "pcm_s16le", "-f", "wav");
    if (convertTo === "mp3") args.push("-c:a", "libmp3lame", "-b:a", bitrate, "-f", "mp3");
    if (convertTo === "flac") args.push("-c:a", "flac", "-compression_level", "8", "-f", "flac");
    if (convertTo === "m4a") args.push("-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart", "-f", "ipod");
  }
  args.push(targetPath);
  await runCommand(ctx, "ffmpeg", args);
}