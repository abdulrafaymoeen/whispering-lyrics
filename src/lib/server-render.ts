// Server-side video renderer using @napi-rs/canvas + ffmpeg rawvideo pipe.
//
// Draws each frame via the SAME render-core code as the browser preview,
// then pipes raw RGBA frames into ffmpeg for H.264 encoding. This gives
// pixel-identical WYSIWYG output — same fonts, shadows, animations, alignment.
//
// Pipeline:
//   for t in [0, duration) at 30fps:
//     render-core.drawAt(t)  →  canvas.getImageData()  →  ffmpeg.stdin
//   ffmpeg: rawvideo RGBA → libx264 + audio → mp4
//
// Both draft and publish use this path; only resolution/CRF/preset differ.

import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createCanvas, loadImage, GlobalFonts } from "@napi-rs/canvas";
import type {
  AlignmentResult,
  AspectRatio,
  PresetConfig,
  RenderResult,
} from "@/types";
import { ASPECT_PRESETS, resolveDimensions } from "./presets";
import { createRenderCore } from "./render-core";
import { FFMPEG, OUTPUTS, ensureDirs, probeDuration } from "./ffmpeg";

// Font files to register from the OS. @napi-rs/canvas auto-discovers most
// system fonts, but we explicitly register the ones our presets reference
// to guarantee availability across platforms.
const FONT_DIRS =
  process.platform === "win32"
    ? ["C:\\Windows\\Fonts"]
    : process.platform === "darwin"
      ? ["/Library/Fonts", "/System/Library/Fonts"]
      : ["/usr/share/fonts/truetype/dejavu", "/usr/share/fonts", "/usr/local/share/fonts"];

const FONT_FILES: Record<string, string> = {
  // family-name → ttf filename
  Georgia: "georgia.ttf",
  "Times New Roman": "times.ttf",
  "Courier New": "cour.ttf",
  Arial: "arial.ttf",
  Verdana: "verdana.ttf",
  "Trebuchet MS": "trebuc.ttf",
  Impact: "impact.ttf",
  "Comic Sans MS": "comic.ttf",
  "Segoe UI": "segoeui.ttf",
};

let fontsRegistered = false;

function registerFonts() {
  if (fontsRegistered) return;
  fontsRegistered = true;
  for (const [family, file] of Object.entries(FONT_FILES)) {
    for (const dir of FONT_DIRS) {
      const fp = path.join(dir, file);
      if (existsSync(fp)) {
        try {
          GlobalFonts.registerFromPath(fp, family);
        } catch {
          /* font already registered or unreadable — skip */
        }
        break;
      }
    }
  }
}

interface ServerRenderArgs {
  audioPath: string;
  imagePath: string;
  sourceW: number;
  sourceH: number;
  aspect: AspectRatio;
  alignment: AlignmentResult;
  preset: PresetConfig;
  mode: "draft" | "publish";
  title?: string;
  titleDuration?: number;
  onProgress?: (t: number, pct: number) => void;
}

export async function renderVideoServer(opts: ServerRenderArgs): Promise<RenderResult> {
  await ensureDirs();
  registerFonts();

  const aspectInfo = ASPECT_PRESETS[opts.aspect];
  const { width, height } = resolveDimensions(aspectInfo, opts.mode, opts.sourceW, opts.sourceH);

  // Load background image
  const image = await loadImage(opts.imagePath);

  // Create canvas + 2D context at target resolution
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");

  // Shared render core — same drawAt() as browser preview
  const core = createRenderCore({
    ctx: ctx as any,
    image: image as any,
    alignment: opts.alignment,
    preset: opts.preset,
    title: opts.title,
    titleDuration: opts.titleDuration,
  });

  // Determine total duration — prefer alignment, fall back to probing audio
  let totalDur = opts.alignment.duration || 0;
  if (totalDur <= 0) {
    totalDur = await probeDuration(opts.audioPath);
  }
  if (totalDur <= 0) {
    throw new Error("cannot determine duration (alignment.duration=0 and audio probe failed)");
  }

  const fps = 30;
  const totalFrames = Math.ceil(totalDur * fps);

  // Quality presets — same as the old drawtext path
  const isDraft = opts.mode === "draft";
  const crf = isDraft ? 32 : 18;
  const presetEnc = isDraft ? "ultrafast" : "slow";
  const audioBitrate = isDraft ? "96k" : "192k";

  const outName = `${opts.mode}_${Date.now()}.mp4`;
  const outPath = path.join(OUTPUTS, outName);

  // ffmpeg: rawvideo RGBA on stdin (stream 0), audio file as stream 1.
  // -shortest caps output to whichever stream ends first (audio length).
  const args = [
    "-y",
    "-f", "rawvideo",
    "-pix_fmt", "rgba",
    "-s", `${width}x${height}`,
    "-r", String(fps),
    "-i", "pipe:0",
    "-i", opts.audioPath,
    "-c:v", "libx264",
    "-preset", presetEnc,
    "-crf", String(crf),
    "-pix_fmt", "yuv420p",
    "-r", String(fps),
    "-c:a", "aac",
    "-b:a", audioBitrate,
    "-shortest",
    "-movflags", "+faststart",
    outPath,
  ];

  return new Promise<RenderResult>((resolve, reject) => {
    const proc = spawn(FFMPEG, args, { windowsHide: true });
    let stderr = "";
    let lastReport = 0;
    let frame = 0;

    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });

    // Catch stdin errors (EPIPE when ffmpeg exits before all frames written)
    proc.stdin.on("error", (e: Error) => {
      reject(new Error(`ffmpeg stdin error: ${e.message}\n${stderr.slice(-2000)}`));
    });

    proc.on("error", reject);
    proc.on("close", async (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exit ${code}\n${stderr.slice(-2000)}`));
        return;
      }
      try {
        const stat = await fs.stat(outPath);
        resolve({
          outputUrl: `/outputs/${outName}`,
          outputName: outName,
          width,
          height,
          duration: totalDur,
          mode: opts.mode,
          sizeBytes: stat.size,
        });
      } catch (e: any) {
        reject(new Error(`output file missing: ${e?.message ?? e}`));
      }
    });

    // Frame loop: draw each frame, extract RGBA, write to ffmpeg stdin.
    // Write frames sequentially to avoid backpressure issues.
    const writeFrame = () => {
      let canWrite = true;
      while (canWrite && frame < totalFrames) {
        const t = frame / fps;
        core.drawAt(t);

        // Extract raw RGBA pixels and pipe to ffmpeg
        const imageData = ctx.getImageData(0, 0, width, height);
        const buf = Buffer.from(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength);
        canWrite = proc.stdin.write(buf);

        frame++;
        // Throttle progress to ~5/sec
        const now = Date.now();
        if (opts.onProgress && now - lastReport > 200) {
          lastReport = now;
          const pct = Math.min(100, Math.round((frame / totalFrames) * 100));
          opts.onProgress(t, pct);
        }
      }

      if (frame >= totalFrames) {
        // All frames written — close stdin so ffmpeg finishes encoding
        proc.stdin.end();
        // Final 100% progress
        if (opts.onProgress) opts.onProgress(totalDur, 100);
      } else {
        // Backpressure — wait for drain event, then continue
        proc.stdin.once("drain", writeFrame);
      }
    };

    // Start piping frames
    writeFrame();
  });
}
