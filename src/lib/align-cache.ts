// Disk-backed cache for whisper transcription + lyric alignment.
// Strategy:
// - Job id = hash(audioName + audioSize + lyricsHash). Same inputs = same job.
// - Per-chunk whisper output saved to workspace/align-cache/<jobId>/chunk_NN.json
//   so processing can resume after a crash / timeout / page reload.
// - Final alignment saved to workspace/align-cache/<jobId>/final.json so a
//   repeat request with same inputs returns instantly.
// - Lyrics hash uses djb2 (fast, no deps) on normalized lyrics text.

import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { ensureDirs } from "./ffmpeg";
import type { AlignmentResult } from "@/types";
import type { WhisperOutput } from "./whisper";

const CACHE_ROOT = path.join(process.cwd(/*turbopackIgnore: true*/), "workspace", "align-cache");

function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  // unsigned hex, 8 chars
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function jobIdFor(audioName: string, audioSize: number, lyrics: string): string {
  const lyricsNorm = lyrics.replace(/\r\n/g, "\n").trim();
  // Bump ALGN_VER when alignment logic changes to invalidate stale caches.
  const ALGN_VER = "v7";
  return `${djb2(audioName)}_${audioSize}_${djb2(lyricsNorm)}_${ALGN_VER}`;
}

function jobDir(jobId: string): string {
  return path.join(CACHE_ROOT, jobId);
}

function chunkFile(jobId: string, index: number): string {
  return path.join(jobDir(jobId), `chunk_${String(index).padStart(3, "0")}.json`);
}

function finalFile(jobId: string): string {
  return path.join(jobDir(jobId), `final.json`);
}

async function ensureCacheDir(jobId: string): Promise<void> {
  await ensureDirs();
  await fs.mkdir(jobDir(jobId), { recursive: true });
}

export async function loadFinalAlignment(jobId: string): Promise<AlignmentResult | null> {
  const f = finalFile(jobId);
  if (!existsSync(f)) return null;
  try {
    const raw = await fs.readFile(f, "utf8");
    return JSON.parse(raw) as AlignmentResult;
  } catch {
    return null;
  }
}

export async function saveFinalAlignment(jobId: string, alignment: AlignmentResult): Promise<void> {
  await ensureCacheDir(jobId);
  await fs.writeFile(finalFile(jobId), JSON.stringify(alignment), "utf8");
}

export async function loadChunkResult(jobId: string, index: number): Promise<WhisperOutput | null> {
  const f = chunkFile(jobId, index);
  if (!existsSync(f)) return null;
  try {
    const raw = await fs.readFile(f, "utf8");
    return JSON.parse(raw) as WhisperOutput;
  } catch {
    return null;
  }
}

export async function saveChunkResult(jobId: string, index: number, out: WhisperOutput): Promise<void> {
  await ensureCacheDir(jobId);
  await fs.writeFile(chunkFile(jobId, index), JSON.stringify(out), "utf8");
}

// Return indices of chunks already cached on disk.
export async function completedChunkIndices(jobId: string, total: number): Promise<Set<number>> {
  const dir = jobDir(jobId);
  if (!existsSync(dir)) return new Set();
  const done = new Set<number>();
  for (let i = 0; i < total; i++) {
    if (existsSync(chunkFile(jobId, i))) done.add(i);
  }
  return done;
}

// Remove all chunk files (keep final.json if present).
export async function clearChunks(jobId: string): Promise<void> {
  const dir = jobDir(jobId);
  if (!existsSync(dir)) return;
  const entries = await fs.readdir(dir).catch(() => []);
  for (const e of entries) {
    if (e.startsWith("chunk_")) {
      await fs.rm(path.join(dir, e), { force: true }).catch(() => {});
    }
  }
}

// Prune cache entries older than maxAgeMs. Called opportunistically (e.g. once
// per align run) to keep the cache from growing unbounded. Returns the number
// of job directories removed. Best-effort: errors are swallowed.
const DEFAULT_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
export async function pruneOldCacheEntries(maxAgeMs: number = DEFAULT_MAX_AGE_MS): Promise<number> {
  if (!existsSync(CACHE_ROOT)) return 0;
  const entries = await fs.readdir(CACHE_ROOT).catch(() => []);
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const entry of entries) {
    const dir = path.join(CACHE_ROOT, entry);
    try {
      const st = await fs.stat(dir);
      if (st.mtimeMs < cutoff) {
        await fs.rm(dir, { recursive: true, force: true });
        removed++;
      }
    } catch {
      /* swallow — maybe deleted concurrently */
    }
  }
  return removed;
}
