// Browser-side Draft renderer using canvas + Web Audio API.
// Plays audio, draws background image (cover-fit), and renders the active
// lyric line with the chosen preset's CSS-equivalent styling.
// Used for live preview (export now happens server-side via server-render.ts).
//
// Drawing logic lives in render-core.ts (shared with server export) so
// preview and export are pixel-identical — WYSIWYG by construction.

import type { AlignmentResult, PresetConfig, AspectRatio } from "@/types";
import { ASPECT_PRESETS, resolveDimensions } from "./presets";
import { createRenderCore } from "./render-core";

export interface DraftRenderHandle {
  canvas: HTMLCanvasElement;
  start: () => Promise<void>;
  stop: () => void;
  seek: (t: number) => void;
  onProgress?: (t: number) => void;
  exportBlob: () => Promise<Blob | null>;
  dispose: () => void;
  drawStatic: (t?: number) => void;
  updatePreset: (preset: PresetConfig) => void;
}

export function createDraftRenderer(opts: {
  canvas: HTMLCanvasElement;
  image: HTMLImageElement;
  audioEl: HTMLAudioElement;
  alignment: AlignmentResult;
  preset: PresetConfig;
  aspect: AspectRatio;
  sourceW: number;
  sourceH: number;
  // Optional title shown before the first lyric line. Displayed from t=0
  // until min(titleDuration, firstLine.start). Defaults to 10 seconds.
  title?: string;
  titleDuration?: number;
}): DraftRenderHandle {
  const { canvas, image, audioEl, alignment, preset, aspect, sourceW, sourceH } = opts;
  const dims = resolveDimensions(ASPECT_PRESETS[aspect], "draft", sourceW, sourceH);
  canvas.width = dims.width;
  canvas.height = dims.height;
  const ctx = canvas.getContext("2d")!;

  // Shared drawing core — identical code path used by server-side export.
  const core = createRenderCore({
    ctx: ctx as any,
    image,
    alignment,
    preset,
    title: opts.title,
    titleDuration: opts.titleDuration,
  });

  let raf = 0;
  let recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [];
  let onProgress: ((t: number) => void) | undefined;
  // MediaElementSource can only be created once per audio element;
  // AudioContext must be closed on dispose to free resources.
  let audioCtx: AudioContext | null = null;
  let mediaSource: MediaElementAudioSourceNode | null = null;

  function drawAt(t: number) {
    core.drawAt(t);
  }

  function loop() {
    const t = audioEl.currentTime;
    drawAt(t);
    onProgress?.(t);
    if (!audioEl.paused && !audioEl.ended) {
      raf = requestAnimationFrame(loop);
    }
  }

  async function start() {
    audioEl.currentTime = 0;
    try {
      await audioEl.play();
    } catch (e: any) {
      // AbortError fires when pause() is called before play() resolves
      // (rapid pause/resume race) or when a browser extension (e.g. IDM)
      // intercepts and aborts the underlying media request. Benign —
      // the audio element's pause event keeps isPlaying in sync upstream.
      if (e?.name === "AbortError") return;
      throw e;
    }
    loop();
  }

  function stop() {
    cancelAnimationFrame(raf);
    audioEl.pause();
  }

  function seek(t: number) {
    const dur = alignment.duration || audioEl.duration || 0;
    const clamped = Math.max(0, Math.min(dur, t));
    audioEl.currentTime = clamped;
    drawAt(clamped);
    onProgress?.(clamped);
  }

  async function exportBlob(): Promise<Blob | null> {
    // Capture canvas + audio via MediaRecorder. Reuse a single
    // AudioContext + MediaElementAudioSourceNode across exports.
    const canvasStream = canvas.captureStream(30);
    if (!audioCtx) {
      audioCtx = new AudioContext();
      mediaSource = audioCtx.createMediaElementSource(audioEl);
    }
    if (audioCtx.state === "suspended") await audioCtx.resume();
    const dest = audioCtx.createMediaStreamDestination();
    mediaSource!.disconnect();
    mediaSource!.connect(dest);
    mediaSource!.connect(audioCtx.destination);
    const mixed = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...dest.stream.getAudioTracks(),
    ]);
    recorder = new MediaRecorder(mixed, { mimeType: pickMime() });
    chunks = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    return new Promise((resolve) => {
      recorder!.onstop = () => resolve(new Blob(chunks, { type: "video/webm" }));
      recorder!.start();
      start().then(() => {
        audioEl.onended = () => {
          recorder!.stop();
          stop();
        };
      });
    });
  }

  function pickMime(): string {
    const candidates = [
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm",
    ];
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported(c)) return c;
    }
    return "video/webm";
  }

  function dispose() {
    stop();
    mediaSource?.disconnect();
    mediaSource = null;
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  }

  function drawStatic(t: number = 0) {
    drawAt(t);
  }

  const handle: DraftRenderHandle = {
    canvas,
    start,
    stop,
    seek,
    exportBlob,
    dispose,
    drawStatic,
    updatePreset: (newPreset: PresetConfig) => {
      core.updatePreset(newPreset);
      // Redraw current frame immediately so the change is visible
      drawAt(audioEl.currentTime);
    },
    set onProgress(fn: (t: number) => void) { onProgress = fn; },
  };
  // Initial draw so the canvas isn't blank before play (shows title at t=0).
  drawAt(0);
  return handle;
}
