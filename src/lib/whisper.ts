// Whisper wrapper using @huggingface/transformers v4.
// Runs in Node (server-side). Model downloads to ./models on first run.
// Returns word-level timestamps for forced alignment with lyrics.
//
// Node has no Web Audio API, so we decode audio to raw 16kHz mono f32le PCM
// via ffmpeg, then pass the Float32Array directly to the pipeline.

import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { pipeline, env } from "@huggingface/transformers";
import { splitAudio, cleanupChunks } from "./ffmpeg";
import {
  jobIdFor,
  loadChunkResult,
  saveChunkResult,
  loadFinalAlignment,
  saveFinalAlignment,
  completedChunkIndices,
  pruneOldCacheEntries,
} from "./align-cache";

env.allowLocalModels = false;
env.cacheDir = path.join(process.cwd(/*turbopackIgnore: true*/), "models");

// onnx-community/whisper-base.en_timestamped is the canonical v4 export with
// alignment_heads configured for `return_timestamps: "word"`. Unlike
// Xenova/whisper-base.en (which needs the output_attentions revision hack),
// this repo has word-level support on `main` and ships fp16/q4f16 ONNX weights
// optimized for the v4 WebGPU runtime.
//
// Override with WHISPER_MODEL env var (e.g. for multilingual: whisper-base_timestamped).
const DEFAULT_MODEL = process.env.WHISPER_MODEL
  ?? "onnx-community/whisper-base.en_timestamped";

// Device preference. v4 ships a C++ WebGPU runtime that works in Node via
// onnxruntime-node 1.23+ (we ship 1.24.3). WebGPU bypasses the DirectML EP
// entirely — critical because DirectML has a known bug with zero-dim KV-cache
// tensors in the Whisper decoder (ONNXRuntime #27118, E_INVALIDARG on
// Reshape_8). WebGPU also matches the runtime tested across ~200 architectures.
//
// Override with WHISPER_DEVICE=cpu to force CPU (e.g. no GPU, server farm).
const DEFAULT_DEVICE = process.env.WHISPER_DEVICE ?? "webgpu";

let pipePromise: Promise<any> | null = null;
// Track which device the current pipeline runs on, so runtime errors can
// trigger a one-shot rebuild on CPU without retrying on the broken device.
let activeDevice: string | null = null;
let cpuFallbackArmed = false;

// Per-module dtype selection. Whisper encoders are extremely sensitive to
// quantization (fp16 encoder causes precision regression on WebGPU, see
// transformers.js #1590), so we keep the encoder at fp32. The decoder is
// less sensitive and benefits from q4f16 (4-bit weights + fp16 activations)
// for ~4x smaller download + faster compute. CPU fallback uses fp32 decoder
// because q8 decoder is broken on v4 runtime (transformers.js #1707).
const DTYPE_WEBGPU = { encoder_model: "fp32", decoder_model_merged: "q4f16" } as const;
const DTYPE_CPU = { encoder_model: "fp32", decoder_model_merged: "fp32" } as const;

// Dispose the pipeline and free GPU/memory resources. Called after sync
// completes so the app doesn't hold GPU memory while idle.
export async function disposePipeline() {
  if (!pipePromise) return;
  try {
    const p = await pipePromise;
    // transformers.js v4 pipelines expose .dispose() on the underlying
    // model sessions. If not available, try .release() or just dereference.
    if (typeof p?.dispose === "function") {
      await p.dispose();
    } else if (p?.model?.dispose) {
      await p.model.dispose();
    }
  } catch (e: any) {
    console.warn(`[whisper] dispose error (non-fatal): ${e?.message ?? e}`);
  }
  pipePromise = null;
  activeDevice = null;
  // Reset CPU fallback so next load tries WebGPU again.
  cpuFallbackArmed = false;
  console.info("[whisper] pipeline disposed, GPU released");
}

function getPipeline() {
  if (!pipePromise) {
    pipePromise = (async () => {
      // Try WebGPU first (if not explicitly disabled).
      if (DEFAULT_DEVICE !== "cpu") {
        try {
          console.info(`[whisper] loading ${DEFAULT_MODEL} on ${DEFAULT_DEVICE} (fp32 encoder + q4f16 decoder)`);
          const p = await pipeline("automatic-speech-recognition", DEFAULT_MODEL, {
            dtype: DTYPE_WEBGPU,
            device: DEFAULT_DEVICE as "webgpu" | "cpu" | "dml" | "cuda",
          });
          // Smoke-test: run a 1-second silence inference to catch runtime EP
          // errors (e.g. WebGPU init fails, driver issue) before real work.
          // The DirectML bug only manifests at runtime, not pipeline build.
          await smokeTest(p);
          activeDevice = DEFAULT_DEVICE;
          console.info(`[whisper] ${DEFAULT_DEVICE} pipeline ready (smoke-test passed)`);
          return p;
        } catch (e: any) {
          console.warn(`[whisper] ${DEFAULT_DEVICE} failed (${e?.message ?? e}), falling back to CPU`);
        }
      }
      // CPU fallback — fp32 encoder + fp32 decoder (q8 broken per #1707).
      try {
        console.info(`[whisper] loading ${DEFAULT_MODEL} on cpu (fp32 encoder + fp32 decoder)`);
        const p = await pipeline("automatic-speech-recognition", DEFAULT_MODEL, {
          dtype: DTYPE_CPU,
          device: "cpu",
        });
        await smokeTest(p);
        activeDevice = "cpu";
        console.info("[whisper] cpu pipeline ready (smoke-test passed)");
        return p;
      } catch (e: any) {
        // Last resort: default dtype (let transformers.js pick).
        console.warn(`[whisper] cpu fp32 failed (${e?.message ?? e}), last-resort default dtype`);
        const p = await pipeline("automatic-speech-recognition", DEFAULT_MODEL, { device: "cpu" });
        activeDevice = "cpu";
        return p;
      }
    })();
  }
  return pipePromise;
}

// Run a tiny inference to validate the pipeline end-to-end. Catches runtime
// EP errors (DirectML Reshape bug, WebGPU init failures) that pipeline
// construction does not. Uses 1 second of silence — fast and deterministic.
async function smokeTest(pipe: any): Promise<void> {
  const silence = new Float32Array(16000); // 1s @ 16kHz
  try {
    await pipe(silence, { return_timestamps: false, chunk_length_s: 1 });
  } catch (e: any) {
    throw new Error(`smoke-test failed: ${e?.message ?? e}`);
  }
}

// One-shot rebuild on CPU after a runtime error on WebGPU/DML. Idempotent —
// only fires once per session, then sticks to CPU. Subsequent calls reuse
// the CPU pipeline via the shared pipePromise.
async function rebuildOnCpu(originalErr: any): Promise<any> {
  if (cpuFallbackArmed || activeDevice === "cpu") {
    throw originalErr; // already on CPU or already tried — give up.
  }
  cpuFallbackArmed = true;
  console.warn(`[whisper] runtime error on ${activeDevice} (${originalErr?.message ?? originalErr}), rebuilding on cpu`);
  pipePromise = (async () => {
    const p = await pipeline("automatic-speech-recognition", DEFAULT_MODEL, {
      dtype: DTYPE_CPU,
      device: "cpu",
    });
    activeDevice = "cpu";
    console.info("[whisper] cpu pipeline rebuilt after runtime error");
    return p;
  })();
  return pipePromise;
}

// Resolve ffmpeg binary (mirrors ffmpeg.ts resolution without importing it
// circularly).
function ffmpegBin(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  const local = path.join(
    process.cwd(/*turbopackIgnore: true*/),
    "ffmpeg-2025-12-22-full_build",
    "bin",
    "ffmpeg.exe"
  );
  return local; // fall back to PATH if missing — spawn will error clearly
}

// Decode any audio file to raw 16kHz mono f32le PCM and return as Float32Array.
// Whisper expects mono 16kHz audio as a Float32Array of samples in [-1, 1].
function decodeToPcm(audioPath: string): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const args = [
      "-y",
      "-i", audioPath,
      "-vn",                    // no video
      "-ac", "1",               // mono
      "-ar", "16000",           // 16kHz
      "-f", "f32le",            // 32-bit little-endian floats
      "-c:a", "pcm_f32le",
      "pipe:1",
    ];
    const p = spawn(ffmpegBin(), args, { windowsHide: true });
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d) => chunks.push(d));
    p.stderr.on("data", (d) => (err += d.toString()));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg decode exit ${code}\n${err.slice(-1500)}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      // f32le bytes → Float32Array (shares underlying buffer)
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      // Copy to detach from the Buffer's underlying ArrayBuffer (which may be
      // larger than the view) — keeps transformers.js happy.
      resolve(f32.slice());
    });
  });
}

export interface WhisperWord {
  word: string;
  start: number;
  end: number;
  probability?: number;
}

export interface WhisperSegment {
  text: string;
  start: number;
  end: number;
  words?: WhisperWord[];
}

export interface WhisperOutput {
  text: string;
  segments: WhisperSegment[];
  words: WhisperWord[];
  duration: number;
}

export async function transcribe(
  audioPath: string,
  opts: { language?: string; wordTimestamps?: boolean } = {}
): Promise<WhisperOutput> {
  const pipe = await getPipeline();
  // Decode to raw PCM Float32Array — required in Node (no AudioContext).
  const audioData = await decodeToPcm(audioPath);
  const wantWords = opts.wordTimestamps !== false;
  // English-only whisper models (.en suffix) reject `language` and `task`
  // options. Only pass them for multilingual models.
  const isEnOnly = DEFAULT_MODEL.includes(".en");
  const pipeOpts: Record<string, unknown> = {
    chunk_length_s: 30,
    stride_length_s: 5,
  };
  if (!isEnOnly) {
    pipeOpts.language = opts.language ?? "en";
    pipeOpts.task = "transcribe";
  }
  // Word-level timestamps: _timestamped models support return_timestamps: "word"
  // natively on `main`. Try word-level first; on failure fall back to segment-level.
  // Runtime EP errors (e.g. WebGPU/DML crash) trigger a one-shot CPU rebuild.
  const runWithRecovery = async (callOpts: Record<string, unknown>) => {
    try {
      return await pipe(audioData, callOpts);
    } catch (e: any) {
      // If the error is a runtime EP crash (not a model-logic error), rebuild
      // on CPU once and retry. This catches the DirectML Reshape bug and any
      // WebGPU driver issues that surface mid-inference.
      const msg = String(e?.message ?? e);
      const isEpError = /E_INVALIDARG|0x80070057|Reshape|ExecuteKernel|DmlExecutionProvider|WebGPU|smoke-test/i.test(msg);
      if (!isEpError) throw e;
      const rebuilt = await rebuildOnCpu(e);
      return await rebuilt(audioData, callOpts);
    }
  };

  let out: any;
  if (wantWords) {
    try {
      out = await runWithRecovery({ ...pipeOpts, return_timestamps: "word" });
    } catch (wordErr: any) {
      console.warn("[whisper] word-level timestamps failed, falling back to segment-level:", wordErr?.message);
      out = await runWithRecovery({ ...pipeOpts, return_timestamps: true });
    }
  } else {
    out = await runWithRecovery({ ...pipeOpts, return_timestamps: false });
  }

  const rawChunks: any[] = Array.isArray(out.chunks) ? out.chunks : [];

  // Detect word-mode output: transformers.js with return_timestamps: "word"
  // returns each WORD as its own chunk (text is a single word, no `c.words`).
  // openai-whisper returns phrase chunks with a `c.words` array. We need to
  // handle both so word-level timestamps aren't silently lost.
  const looksLikeWordMode =
    wantWords &&
    rawChunks.length > 0 &&
    rawChunks.every((c) => {
      const t = String(c.text ?? "").trim();
      // Single-word chunk: no internal whitespace and non-empty.
      return t.length > 0 && !/\s/.test(t);
    });

  const words: WhisperWord[] = [];
  const segments: WhisperSegment[] = [];

  if (looksLikeWordMode) {
    // Word mode: each chunk is one word. Build words[] directly.
    for (const c of rawChunks) {
      const start = c.timestamp?.[0] ?? 0;
      const end = c.timestamp?.[1] ?? c.timestamp?.[0] ?? start;
      words.push({
        word: String(c.text ?? "").trim(),
        start: Number(start),
        end: Number(end),
        probability: c.probability,
      });
    }
    // Group words into phrase-level segments for the no-lyrics path
    // (transcribeAsLyrics) and segment-fallback aligner. Group by sentence
    // boundaries: punctuation OR a gap > 0.5s between words.
    let cur: WhisperWord[] = [];
    let curStart = 0;
    const flush = (end: number) => {
      if (!cur.length) return;
      const text = cur.map((w) => w.word).join(" ").replace(/\s+/g, " ").trim();
      if (text) {
        segments.push({
          text,
          start: curStart,
          end: end > curStart ? end : curStart + 0.5,
          words: cur,
        });
      }
      cur = [];
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!cur.length) curStart = w.start;
      const prev = cur[cur.length - 1];
      cur.push(w);
      const endsSentence = /[.!?]$/.test(w.word);
      const bigGap = prev && w.start - prev.end > 0.5;
      if (endsSentence || bigGap || i === words.length - 1) {
        flush(w.end);
      }
    }
  } else {
    // Segment/phrase mode: chunks are phrase segments, possibly with c.words.
    for (const c of rawChunks) {
      const seg: WhisperSegment = {
        text: String(c.text ?? "").trim(),
        start: c.timestamp?.[0] ?? 0,
        end: c.timestamp?.[1] ?? c.timestamp?.[0] ?? 0,
      };
      if (Array.isArray(c.words)) {
        const ws: WhisperWord[] = c.words.map((w: any) => ({
          word: String(w.word ?? ""),
          start: Number(w.start ?? w.timestamp?.[0] ?? 0),
          end: Number(w.end ?? w.timestamp?.[1] ?? w.start ?? 0),
          probability: w.probability,
        }));
        seg.words = ws;
        words.push(...ws);
      }
      segments.push(seg);
    }
  }

  // Fallback: some pipelines surface a flat word array on out.words
  if (!words.length && Array.isArray(out.words)) {
    for (const w of out.words) {
      words.push({
        word: String(w.word ?? ""),
        start: Number(w.start ?? 0),
        end: Number(w.end ?? w.start ?? 0),
        probability: w.probability,
      });
    }
  }

  // Post-process: clamp smeared word timestamps.
  // Whisper cross-attention alignment is reliable for word STARTS but smears
  // ENDS (and segment-first word STARTS inherit the segment boundary, which
  // can be many seconds before the actual vocal). Fix:
  //   - First word of a segment with over-long duration: trust END (it abuts
  //     the next word), pull START back to end - est(word).
  //   - Last word / interior word with over-long duration: trust START, push
  //     END forward to start + est(word).
  // est(word) = 0.3 + 0.06 * chars (crude per-char estimate, capped at MAX).
  // Applied per-segment so segment-relative logic stays correct BEFORE the
  // chunk-offset stitch in transcribeChunked().
  clampSmearedWordTimestamps(segments, words);

  const duration = segments.length
    ? segments[segments.length - 1].end
    : 0;

  return { text: String(out.text ?? "").trim(), segments, words, duration };
}

// Clamp over-long word durations caused by whisper cross-attention smearing.
// See transcribe() for the full rationale.
const MAX_WORD_SEC = 1.5;
function estimateWordSec(word: string): number {
  // Strip punctuation for length estimate.
  const n = word.replace(/[^\p{L}\p{N}]/gu, "").length || 1;
  return Math.min(MAX_WORD_SEC, 0.3 + 0.06 * n);
}

function clampSmearedWordTimestamps(
  segments: WhisperSegment[],
  words: WhisperWord[]
): void {
  // Per-segment clamping. Words without a segment (word-mode grouping) are
  // already in segments with `words` set; handle those too.
  for (const seg of segments) {
    const ws = seg.words && seg.words.length ? seg.words : [];
    if (!ws.length) continue;
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      const dur = w.end - w.start;
      if (dur <= MAX_WORD_SEC) continue;
      const est = estimateWordSec(w.word);
      if (i === 0) {
        // First word: trust END (abuts next word). Pull start forward.
        const newStart = w.end - est;
        if (newStart > w.start) {
          w.start = newStart;
          // Also tighten the segment start so it doesn't leak into the
          // segment-fallback aligner.
          seg.start = newStart;
        }
      } else {
        // Interior or last word: trust START. Push end back.
        const newEnd = w.start + est;
        if (newEnd < w.end) {
          w.end = newEnd;
          if (i === ws.length - 1) {
            // Last word: also tighten segment end.
            seg.end = newEnd;
          }
        }
      }
    }
  }
  // Word-mode path: words[] is the same array references as seg.words, so the
  // loop above already updated them. For the segment-mode path where words[]
  // was pushed from c.words, those are the same object references too. No
  // second pass needed. If somehow words[] has entries not in any segment,
  // clamp them standalone using neighbor trust logic on the flat list.
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.end - w.start <= MAX_WORD_SEC) continue;
    const est = estimateWordSec(w.word);
    const next = words[i + 1];
    if (next && next.start >= w.end) {
      // Trust end (abuts next), pull start forward.
      const newStart = w.end - est;
      if (newStart > w.start) w.start = newStart;
    } else {
      // Trust start, push end back.
      const newEnd = w.start + est;
      if (newEnd < w.end) w.end = newEnd;
    }
  }
}

// ===== Chunked transcription for long audio =====
// Splits the input audio into ~60s chunks (ffmpeg stream copy = fast), then
// transcribes each chunk independently through whisper. Per-chunk results are
// stitched back together with time offsets to produce a single WhisperOutput
// equivalent to transcribing the whole file, but with bounded per-call runtime
// and resumability.
//
// Benefits:
//   - Each whisper call is bounded (~60s audio => ~30s-2min compute on CPU)
//   - HTTP/SSE timeouts can't kill the whole job; client can reconnect + resume
//   - Per-chunk disk cache means a crash mid-file only loses the active chunk
//   - Progress callback fires after each chunk completes

export interface ChunkProgress {
  chunkIndex: number;
  totalChunks: number;
  startOffset: number;
  chunkDuration: number;
  resumed: boolean; // true if this chunk was loaded from cache
}

export interface ChunkedTranscribeOpts {
  language?: string;
  wordTimestamps?: boolean;
  chunkSeconds?: number;
  jobId: string;
  audioSize: number;
  lyrics: string;
  onProgress?: (p: ChunkProgress) => void;
  // If true, after a successful full run, delete chunk files (final.json kept).
  cleanupOnSuccess?: boolean;
  // Optional abort signal — checked between chunks. If aborted, rejects with
  // AbortError. Already-completed chunks remain cached for resume.
  signal?: AbortSignal;
}

export async function transcribeChunked(
  audioPath: string,
  audioName: string,
  opts: ChunkedTranscribeOpts
): Promise<WhisperOutput> {
  // 1. Split audio into chunks (fast, stream copy).
  const { chunks, totalDuration } = await splitAudio(audioPath, {
    chunkSeconds: opts.chunkSeconds ?? 60,
    jobId: opts.jobId,
  });

  // 2. Process each chunk — load from cache if available, else transcribe + save.
  const alreadyDone = await completedChunkIndices(opts.jobId, chunks.length);
  const allWords: WhisperWord[] = [];
  const allSegments: WhisperSegment[] = [];
  let fullText = "";

  for (const chunk of chunks) {
    // Check for client abort before starting each chunk. Already-completed
    // chunks stay cached, so a resume after abort picks up where we left off.
    if (opts.signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    let chunkOut: WhisperOutput | null = null;
    if (alreadyDone.has(chunk.index)) {
      chunkOut = await loadChunkResult(opts.jobId, chunk.index);
    }
    if (chunkOut) {
      opts.onProgress?.({
        chunkIndex: chunk.index,
        totalChunks: chunks.length,
        startOffset: chunk.startOffset,
        chunkDuration: chunk.duration,
        resumed: true,
      });
    } else {
      chunkOut = await transcribe(chunk.path, {
        language: opts.language,
        wordTimestamps: opts.wordTimestamps,
      });
      await saveChunkResult(opts.jobId, chunk.index, chunkOut);
      opts.onProgress?.({
        chunkIndex: chunk.index,
        totalChunks: chunks.length,
        startOffset: chunk.startOffset,
        chunkDuration: chunk.duration,
        resumed: false,
      });
    }

    // Stitch: shift word/segment timestamps by chunk.startOffset
    const offset = chunk.startOffset;
    for (const w of chunkOut.words) {
      allWords.push({
        word: w.word,
        start: w.start + offset,
        end: w.end + offset,
        probability: w.probability,
      });
    }
    for (const s of chunkOut.segments) {
      allSegments.push({
        text: s.text,
        start: s.start + offset,
        end: s.end + offset,
        words: s.words?.map((w) => ({
          word: w.word,
          start: w.start + offset,
          end: w.end + offset,
          probability: w.probability,
        })),
      });
    }
    fullText += (fullText && !fullText.endsWith(" ") ? " " : "") + chunkOut.text;
  }

  if (opts.cleanupOnSuccess) {
    await cleanupChunks(opts.jobId);
  }

  return {
    text: fullText.trim(),
    segments: allSegments,
    words: allWords,
    duration: totalDuration,
  };
}

// Convenience: run chunked transcription + lyric alignment with disk caching
// of the final alignment. Returns the alignment. If a cached final alignment
// exists for these inputs, returns it instantly without running whisper.
export async function alignChunked(
  audioPath: string,
  audioName: string,
  audioSize: number,
  lyrics: string,
  opts: Omit<ChunkedTranscribeOpts, "jobId" | "audioSize" | "lyrics"> & {
    align: (lyrics: string, whisper: WhisperOutput) => any;
  }
) {
  const jobId = jobIdFor(audioName, audioSize, lyrics);
  const cached = await loadFinalAlignment(jobId);
  if (cached) {
    opts.onProgress?.({
      chunkIndex: 0,
      totalChunks: 0,
      startOffset: 0,
      chunkDuration: 0,
      resumed: true,
    });
    return { alignment: cached, jobId, fromCache: true };
  }
  // Opportunistic cache prune — fire-and-forget. Removes entries older than 30 days.
  pruneOldCacheEntries().catch(() => {});
  const whisper = await transcribeChunked(audioPath, audioName, {
    ...opts,
    jobId,
    audioSize,
    lyrics,
  });
  if (opts.signal?.aborted) {
    throw new DOMException("aborted", "AbortError");
  }
  const alignment = opts.align(lyrics, whisper);
  await saveFinalAlignment(jobId, alignment);
  return { alignment, jobId, fromCache: false };
}
