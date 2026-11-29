// Shared preview hook — used by both desktop (page.tsx) and mobile
// (mobile-layout.tsx). Encapsulates the canvas renderer lifecycle,
// playback controls, timeline auto-scroll, and keyboard shortcuts.
//
// Both layouts call this hook and get back refs + control functions.
// Each layout keeps its own JSX — only the logic is shared.

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AlignmentResult, AspectInfo, PresetConfig } from "@/types";
import { createDraftRenderer, type DraftRenderHandle } from "./draft-render";

interface UploadedFileLike {
  name: string;
  url: string;
}

interface UsePreviewOpts {
  mounted: boolean;
  image: UploadedFileLike | null;
  audio: UploadedFileLike | null;
  alignment: AlignmentResult | null;
  aspect: AspectInfo | null;
  presetCfg: PresetConfig;
  title: string;
  titleDuration: number;
  // Undo/redo — passed in so keyboard shortcuts can trigger them.
  undoAlignment: () => void;
  redoAlignment: () => void;
  // Error reporting for image load failures.
  setStatus: (s: { msg: string; kind: "ok" | "err" | "" }) => void;
}

export function usePreview(opts: UsePreviewOpts) {
  const {
    mounted,
    image,
    audio,
    alignment,
    aspect,
    presetCfg,
    title,
    titleDuration,
    undoAlignment,
    redoAlignment,
    setStatus,
  } = opts;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rendererRef = useRef<DraftRenderHandle | null>(null);
  const previewWrapRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const [previewTime, setPreviewTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  // Track when canvas/audio elements are actually mounted in the DOM.
  // On mobile they only exist when the preview tab is active, so the
  // renderer-creation effect needs to re-run when they appear.
  const [elementsReady, setElementsReady] = useState(false);
  const setCanvas = useCallback((el: HTMLCanvasElement | null) => {
    canvasRef.current = el;
    setElementsReady(!!el && !!audioRef.current);
  }, []);
  const setAudioEl = useCallback((el: HTMLAudioElement | null) => {
    audioRef.current = el;
    setElementsReady(!!el && !!canvasRef.current);
  }, []);

  // Rebuild renderer when structural inputs change (image, alignment, aspect).
  // Preset changes are handled live via updatePreset — no rebuild needed.
  useEffect(() => {
    if (!image || !canvasRef.current || !audioRef.current) return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = image.url;
    img.onload = () => {
      if (alignment && aspect) {
        rendererRef.current?.dispose();
        rendererRef.current = createDraftRenderer({
          canvas: canvasRef.current!,
          image: img,
          audioEl: audioRef.current!,
          alignment,
          preset: presetCfg,
          aspect: aspect.ratio,
          sourceW: img.naturalWidth,
          sourceH: img.naturalHeight,
          title: title.trim() || undefined,
          titleDuration,
        });
        rendererRef.current.onProgress = (t) => setPreviewTime(t);
      }
    };
    img.onerror = () => {
      setStatus({ msg: `Failed to load image: ${image.name}`, kind: "err" });
    };
    return () => {
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [image, alignment, aspect, title, titleDuration, elementsReady]);

  // Live preset updates — no rebuild, no playback interruption.
  useEffect(() => {
    rendererRef.current?.updatePreset(presetCfg);
  }, [presetCfg]);

  const togglePlay = useCallback(async () => {
    const h = rendererRef.current;
    if (!h) return;
    if (isPlaying) {
      h.stop();
      setIsPlaying(false);
    } else {
      try {
        await h.start();
        // Guard: user may have hit Pause (or IDM aborted the load) while
        // play() was resolving. Only flip to playing if audio actually
        // started — the audio element's own play/pause events keep
        // isPlaying authoritative via the useEffect below.
        if (!audioRef.current?.paused) setIsPlaying(true);
      } catch {
        /* AbortError already handled inside start(); ignore here too */
      }
    }
  }, [isPlaying]);

  const seekTo = useCallback((t: number) => {
    const h = rendererRef.current;
    if (!h) return;
    h.seek(t);
    setPreviewTime(t);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const wrap = previewWrapRef.current;
    if (!wrap) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      wrap.requestFullscreen().catch(() => {});
    }
  }, []);

  // Sync isPlaying when audio ends naturally
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onEnded = () => setIsPlaying(false);
    const onPlay = () => setIsPlaying(true);
    const onPause = () => setIsPlaying(false);
    el.addEventListener("ended", onEnded);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    return () => {
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
    };
  }, [audio?.url]);

  const activeLine = useMemo(
    () => alignment?.lines.find((l) => previewTime >= l.start && previewTime < l.end),
    [alignment, previewTime],
  );

  const totalDur = mounted && alignment ? alignment.duration : 0;

  // Auto-scroll timeline to keep active line in view during playback.
  useEffect(() => {
    if (!timelineRef.current || !alignment) return;
    const el = timelineRef.current.querySelector<HTMLElement>(".line.active");
    if (!el) return;
    const c = timelineRef.current;
    const cRect = c.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (eRect.top < cRect.top + 30 || eRect.bottom > cRect.bottom - 30) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [activeLine?.id, alignment]);

  // Spacebar toggles playback — but not when typing in an input/textarea.
  // Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y handle undo/redo.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redoAlignment();
        else undoAlignment();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redoAlignment();
        return;
      }
      if (e.code !== "Space") return;
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable) return;
      if (!alignment) return;
      e.preventDefault();
      togglePlay();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alignment, isPlaying, undoAlignment, redoAlignment, togglePlay]);

  return {
    canvasRef,
    setCanvas,
    audioRef,
    setAudioEl,
    previewWrapRef,
    timelineRef,
    rendererRef,
    previewTime,
    isPlaying,
    activeLine,
    totalDur,
    togglePlay,
    seekTo,
    toggleFullscreen,
  };
}
