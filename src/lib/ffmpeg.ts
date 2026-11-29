// ffmpeg utilities: binary resolution, video splitting, audio chunking.
// Video rendering (drawtext) has been replaced by server-render.ts which
// uses @napi-rs/canvas for WYSIWYG output matching the browser preview.
// This module retains split/splitAudio/probeDuration used by other APIs.

import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import type { AlignmentResult } from "@/types";

// Resolve ffmpeg/ffprobe binary path.
// Priority: FFMPEG_PATH env > local bundled build > system PATH.

function resolveFfmpeg(): string {
  if (process.env.FFMPEG_PATH && existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  const local = path.join(process.cwd(/*turbopackIgnore: true*/), "ffmpeg-2025-12-22-full_build", "bin", "ffmpeg.exe");
  if (existsSync(local)) return local;
  return "ffmpeg"; // fall back to PATH
}

export const FFMPEG = resolveFfmpeg();
const FFPROBE = (() => {
  if (process.env.FFPROBE_PATH && existsSync(process.env.FFPROBE_PATH)) {
    return process.env.FFPROBE_PATH;
  }
  const dir = path.dirname(FFMPEG);
  const local = path.join(dir, "ffprobe.exe");
  if (existsSync(local)) return local;
  return "ffprobe";
})();

export const WORKSPACE = path.join(process.cwd(/*turbopackIgnore: true*/), "workspace");
export const OUTPUTS = path.join(process.cwd(/*turbopackIgnore: true*/), "outputs");

export async function ensureDirs() {
  await fs.mkdir(WORKSPACE, { recursive: true });
  await fs.mkdir(OUTPUTS, { recursive: true });
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let err = "";
    p.stderr.on("data", (d) => (err += d.toString()));
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}\n${err.slice(-2000)}`))
    );
  });
}

export async function splitVideo(
  inputName: string,
  segmentDuration: number,
  outFolderName: string
): Promise<{ folder: string; segments: { name: string; url: string; duration: number; sizeBytes: number }[]; count: number }> {
  await ensureDirs();
  const inputPath = path.join(OUTPUTS, inputName);
  if (!existsSync(inputPath)) {
    throw new Error(`Input not found: ${inputName}`);
  }
  const folder = path.join(OUTPUTS, outFolderName);
  await fs.mkdir(folder, { recursive: true });

  // Probe duration via ffprobe
  const dur = await probeDuration(inputPath);
  const count = Math.ceil(dur / segmentDuration);
  const baseName = path.basename(inputName, path.extname(inputName));

  // Single ffmpeg invocation using the segment muxer — much faster than
  // spawning N ffmpeg processes. -reset_timestamps 1 makes each segment
  // start at 0:00. Stream copy (-c copy) = no re-encode = lossless + fast.
  const segPattern = path.join(folder, `${baseName}_part%02d.mp4`);
  const args = [
    "-y",
    "-i", inputPath,
    "-c", "copy",
    "-avoid_negative_ts", "make_zero",
    "-f", "segment",
    "-segment_time", segmentDuration.toFixed(3),
    "-reset_timestamps", "1",
    segPattern,
  ];
  await run(FFMPEG, args);

  // Collect generated segment files and their sizes.
  const segments: { name: string; url: string; duration: number; sizeBytes: number }[] = [];
  for (let i = 0; i < count; i++) {
    const segName = `${baseName}_part${String(i + 1).padStart(2, "0")}.mp4`;
    const segPath = path.join(folder, segName);
    if (!existsSync(segPath)) break; // segment muxer may produce fewer
    const stat = await fs.stat(segPath);
    segments.push({
      name: segName,
      url: `/outputs/${outFolderName}/${segName}`,
      duration: Math.min(segmentDuration, dur - i * segmentDuration),
      sizeBytes: stat.size,
    });
  }

  return { folder: outFolderName, segments, count: segments.length };
}

export async function probeDuration(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const p = spawn(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file]);
    let out = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.on("close", (code) => (code === 0 ? resolve(parseFloat(out) || 0) : reject(new Error(`ffprobe exit ${code}`))));
    p.on("error", reject);
  });
}

// Split an audio file into ~chunkSeconds chunks for bounded whisper processing.
// Uses stream copy (-c copy) so split is fast and lossless. Returns absolute
// paths to chunk files plus their start offset in the original audio (seconds).
// Chunks are written under workspace/audio-chunks/<jobId>/.
export interface AudioChunk {
  index: number;
  path: string;
  startOffset: number; // seconds in original audio where this chunk begins
  duration: number;    // seconds
}

export async function splitAudio(
  inputPath: string,
  opts: { chunkSeconds?: number; jobId?: string } = {}
): Promise<{ chunks: AudioChunk[]; totalDuration: number }> {
  const chunkSeconds = opts.chunkSeconds ?? 60;
  const jobId = opts.jobId ?? `default_${Date.now()}`;
  await ensureDirs();
  const totalDuration = await probeDuration(inputPath);
  const count = Math.max(1, Math.ceil(totalDuration / chunkSeconds));
  const chunkDir = path.join(WORKSPACE, "audio-chunks", jobId);
  await fs.mkdir(chunkDir, { recursive: true });
  const ext = path.extname(inputPath) || ".wav";
  const base = path.basename(inputPath, ext);

  const chunks: AudioChunk[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * chunkSeconds;
    const dur = Math.min(chunkSeconds, totalDuration - start);
    const chunkPath = path.join(chunkDir, `${base}_chunk${String(i).padStart(3, "0")}${ext}`);
    // Skip if already exists (resume support)
    if (!existsSync(chunkPath)) {
      const args = [
        "-y",
        "-ss", start.toFixed(3),
        "-i", inputPath,
        "-t", dur.toFixed(3),
        "-c", "copy",
        "-avoid_negative_ts", "make_zero",
        chunkPath,
      ];
      await run(FFMPEG, args);
    }
    chunks.push({ index: i, path: chunkPath, startOffset: start, duration: dur });
  }
  return { chunks, totalDuration };
}

// Remove chunk directory after successful processing.
export async function cleanupChunks(jobId: string): Promise<void> {
  const dir = path.join(WORKSPACE, "audio-chunks", jobId);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
