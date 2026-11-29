"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type {
  AlignmentResult,
  AspectInfo,
  PresetConfig,
  RenderMode,
  RenderResult,
  SplitResult,
  UploadAck,
} from "@/types";
import { PRESETS, ASPECT_PRESETS, defaultPresetConfig, getPreset } from "@/lib/presets";
import { PresetSection, ColorInput } from "./preset-section";
import { usePreview } from "@/lib/use-preview";
import { MobileLayout } from "./mobile-layout";

interface UploadedFile {
  name: string;
  displayName?: string;
  url: string;
  aspect?: AspectInfo;
}

// Persist state to localStorage. SSR-safe: returns initial on first render,
// hydrates from storage in an effect. Tolerates JSON parse failures.
const STORAGE_PREFIX = "lvs:";
function loadStored<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    if (raw == null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// Gate persisted state behind a mount flag to avoid SSR/CSR hydration
// mismatch (server has no localStorage → renders empty; client has
// persisted values → renders them). Callers use `mounted` to render
// the persisted value only after hydration completes.
function useMounted() {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
}

// Media query hook — SSR-safe (returns false on server, updates on mount).
function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window === "undefined") return () => {};
      const mql = window.matchMedia(query);
      const handler = () => onChange();
      mql.addEventListener("change", handler);
      return () => mql.removeEventListener("change", handler);
    },
    () => (typeof window !== "undefined" && window.matchMedia(query).matches),
    () => false,
  );
}
function usePersistentState<T>(key: string, initial: T) {
  const [state, setState] = useState<T>(() => loadStored<T>(key, initial));
  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(state));
    } catch {
      /* quota or serialization error — ignore */
    }
  }, [key, state]);
  return [state, setState] as const;
}

// ColorTabs: tabbed Text / secondary (shadow/glow/accent/bar/cursor) color picker.
function ColorTabs({ cfg, onChange }: { cfg: PresetConfig; onChange: (c: PresetConfig) => void }) {
  const [tab, setTab] = useState<"text" | "second">("text");
  const preset = getPreset(cfg.presetId);
  // Find the preset's secondary color param (any color param whose key !== "color").
  const secondParam = preset.params.find((p) => p.type === "color" && p.key !== "color");
  const secondLabel = secondParam ? secondParam.label.replace(/ color$/i, "") : null;
  const secondKey = secondParam?.key;
  const textValue = String(cfg.params.color ?? "#ffffff");
  const secondValue = secondKey ? String(cfg.params[secondKey] ?? secondParam?.default ?? "#000000") : "#000000";

  return (
    <div className="render-color-section">
      <div className="color-tabs">
        <button
          className={`color-tab ${tab === "text" ? "active" : ""}`}
          onClick={() => setTab("text")}
        >
          Text
        </button>
        {secondLabel && secondKey && (
          <button
            className={`color-tab ${tab === "second" ? "active" : ""}`}
            onClick={() => setTab("second")}
          >
            {secondLabel}
          </button>
        )}
      </div>
      {tab === "text" ? (
        <ColorInput
          value={textValue}
          onChange={(v) => onChange({ ...cfg, params: { ...cfg.params, color: v } })}
        />
      ) : secondKey ? (
        <ColorInput
          value={secondValue}
          onChange={(v) => onChange({ ...cfg, params: { ...cfg.params, [secondKey]: v } })}
        />
      ) : null}
    </div>
  );
}

export default function Page() {
  // Gate persisted state behind mount to avoid SSR hydration mismatch.
  // Before mount, persisted values render as their initial (empty) state.
  const mounted = useMounted();
  // Mobile detection — phones/tablets get MobileLayout.
  // Uses max-width:1024px to catch phones in both portrait and landscape
  // (iPhone landscape can be 844px+ wide). Tablets ≤1024px also get mobile.
  const isMobile = useMediaQuery("(max-width: 1024px)");
  // Inputs (persisted across reloads)
  const [audio, setAudio] = usePersistentState<UploadedFile | null>(
    "audio",
    null,
  );
  const [image, setImage] = usePersistentState<UploadedFile | null>(
    "image",
    null,
  );
  const [lyrics, setLyrics] = usePersistentState<string>("lyrics", "");
  const [title, setTitle] = usePersistentState<string>("title", "");
  const [titleDuration, setTitleDuration] = usePersistentState<number>("titleDuration", 10);
  const [aspect, setAspect] = usePersistentState<AspectInfo | null>(
    "aspect",
    null,
  );
  const [presetCfg, setPresetCfg] = usePersistentState<PresetConfig>(
    "preset",
    defaultPresetConfig("fade-center"),
  );
  const [alignment, setAlignment] = usePersistentState<AlignmentResult | null>(
    "alignment",
    null,
  );
  const [segDur, setSegDur] = usePersistentState<number>("segDur", 30);
  // Draft and Publish results stored separately so switching tabs keeps both.
  const [draftOut, setDraftOut] = usePersistentState<RenderResult | null>(
    "draftOut",
    null,
  );
  const [publishOut, setPublishOut] = usePersistentState<RenderResult | null>(
    "publishOut",
    null,
  );
  // Active preview tab: live canvas preview, draft render, or publish render.
  const [viewMode, setViewMode] = useState<"preview" | "draft" | "publish">("preview");
  // Derived: the render result for the active tab (null when in live preview).
  const renderOut = viewMode === "draft" ? draftOut : viewMode === "publish" ? publishOut : null;
  // Split targets whichever render exists, regardless of active tab.
  const splitSource = renderOut ?? draftOut ?? publishOut;
  const [splitOut, setSplitOut] = usePersistentState<SplitResult | null>(
    "splitOut",
    null,
  );

  // Build a default alignment (all timestamps 0:00) from raw lyrics text.
  // Used when user pastes lyrics before AI sync, so the timeline is editable.
  const makeDefaultAlignment = useCallback((raw: string): AlignmentResult => {
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((text, i) => ({
        id: i,
        text,
        start: 0,
        end: 0,
      }));
    return { lines, duration: 0, model: "manual" };
  }, []);

  // When lyrics change, regenerate the default timeline IF the current
  // alignment doesn't match the new lyric lines (count or text). This keeps
  // manual edits when only timestamps were touched, but rebuilds when the
  // user adds/removes/edits lyric lines. AI sync overwrites this later.
  useEffect(() => {
    if (!mounted) return;
    const rawLines = lyrics
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const cur = alignment?.lines ?? [];
    const sameShape =
      cur.length === rawLines.length &&
      cur.every((l, i) => l.text === rawLines[i]);
    if (!sameShape) {
      setAlignment(makeDefaultAlignment(lyrics));
    }
  }, [lyrics, mounted, alignment, makeDefaultAlignment, setAlignment]);

  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<{
    msg: string;
    kind: "ok" | "err" | "";
  }>({ msg: "", kind: "" });
  // Auto-clear success status after 8s — errors persist until next action.
  useEffect(() => {
    if (status.kind !== "ok") return;
    const id = setTimeout(() => setStatus({ msg: "", kind: "" }), 8000);
    return () => clearTimeout(id);
  }, [status]);
  // Custom confirm modal state (replaces native confirm() for styling).
  const [confirmState, setConfirmState] = useState<{
    message: string;
    onConfirm: () => void;
  } | null>(null);
  const askConfirm = useCallback((message: string, onConfirm: () => void) => {
    setConfirmState({ message, onConfirm });
  }, []);
  const dismissConfirm = useCallback(() => setConfirmState(null), []);

  // Undo/redo history for alignment edits. We track snapshots on every
  // user-initiated alignment mutation (timeline edits, deletes). AI sync
  // and lyrics-change regeneration reset history.
  const [undoStack, setUndoStack] = useState<AlignmentResult[]>([]);
  const [redoStack, setRedoStack] = useState<AlignmentResult[]>([]);
  // Drag-to-reorder state
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  // Wrap setAlignment to push the previous value onto the undo stack.
  const updateAlignment = useCallback((next: AlignmentResult | ((prev: AlignmentResult | null) => AlignmentResult)) => {
    setAlignment((prev) => {
      if (prev) setUndoStack((s) => [...s.slice(-49), prev]);
      const resolved = typeof next === "function" ? next(prev) : next;
      setRedoStack([]);
      return resolved;
    });
  }, [setAlignment]);
  const undoAlignment = useCallback(() => {
    setUndoStack((stack) => {
      if (!stack.length) return stack;
      const prev = stack[stack.length - 1];
      setAlignment((cur) => {
        if (cur) setRedoStack((r) => [...r, cur]);
        return prev;
      });
      return stack.slice(0, -1);
    });
  }, [setAlignment]);
  const redoAlignment = useCallback(() => {
    setRedoStack((stack) => {
      if (!stack.length) return stack;
      const next = stack[stack.length - 1];
      setAlignment((cur) => {
        if (cur) setUndoStack((s) => [...s.slice(-49), cur]);
        return next;
      });
      return stack.slice(0, -1);
    });
  }, [setAlignment]);

  // Reorder timeline lines: move line at `from` to `to`, reindex ids, update lyrics.
  const reorderLines = useCallback((from: number, to: number) => {
    if (from === to) return;
    setAlignment((prev) => {
      if (!prev) return prev;
      const lines = [...prev.lines];
      const [moved] = lines.splice(from, 1);
      lines.splice(to, 0, moved);
      const reindexed = lines.map((x, i) => ({ ...x, id: i }));
      setLyrics(reindexed.map((x) => x.text).join("\n"));
      return { ...prev, lines: reindexed };
    });
  }, [setAlignment]);

  // Normalize presetCfg: ensure padding/autoFit exist (backward compat with
  // configs saved before these fields were added).
  useEffect(() => {
    if (presetCfg.padding == null || presetCfg.autoFit == null) {
      setPresetCfg({
        ...presetCfg,
        padding: presetCfg.padding ?? 8,
        autoFit: presetCfg.autoFit ?? false,
      });
    }
  }, [presetCfg, setPresetCfg]);

  // ===== Preview (shared hook — used by both desktop and mobile) =====
  const {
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
  } = usePreview({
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
  });

  // ===== Uploads =====
  const upload = useCallback(async (file: File, kind: "audio" | "image") => {
    setBusy(`Uploading ${kind}...`);
    setStatus({ msg: "", kind: "" });
    const fd = new FormData();
    fd.append("file", file);
    try {
      const r = await fetch("/api/upload", { method: "POST", body: fd });
      const j = (await r.json()) as UploadAck & {
        aspect?: AspectInfo;
        error?: string;
      };
      if (!r.ok) throw new Error(j.error ?? "upload failed");
      const u: UploadedFile = { name: j.name, displayName: j.originalName ?? j.name, url: j.url, aspect: j.aspect };
      if (kind === "audio") setAudio(u);
      else {
        setImage(u);
        if (u.aspect) {
          setAspect(u.aspect);
          setStatus({ msg: `Inferred aspect: ${u.aspect.label}`, kind: "ok" });
        }
      }
    } catch (e: any) {
      setStatus({ msg: e?.message ?? String(e), kind: "err" });
    } finally {
      setBusy(null);
    }
  }, [setAudio, setImage, setAspect, setBusy, setStatus]);

  const onFile = (
    e: React.ChangeEvent<HTMLInputElement>,
    kind: "audio" | "image",
  ) => {
    const f = e.target.files?.[0];
    if (f) upload(f, kind);
  };

  // ===== Align =====
  const [alignProgress, setAlignProgress] = useState<{
    completed: number;
    total: number;
    percent: number;
    fromCache?: boolean;
  } | null>(null);

  // ===== Align (chunked, streamed via SSE) =====
  // Uses fetch + ReadableStream to consume SSE-style events from
  // /api/align/stream. Falls back to plain JSON POST if the stream fails to
  // start. Per-chunk disk cache on the server means a disconnect/reload can
  // resume from the last completed chunk on the next run.
  const runAlign = useCallback(async () => {
    if (!audio) {
      setStatus({ msg: "Need audio", kind: "err" });
      return;
    }
    // Lyrics optional: if empty, whisper transcribes them; if provided, we
    // match them and fill any gaps with transcription.
    setBusy(lyrics.trim()
      ? "Starting lyric sync..."
      : "No lyrics provided — transcribing audio with Whisper..."
    );
    setAlignProgress(null);
    setStatus({ msg: "", kind: "" });

    const finishWith = (j: AlignmentResult & { fromCache?: boolean; error?: string }, fromCache: boolean) => {
      setAlignment(j);
      setStatus({
        msg: fromCache
          ? `Loaded cached alignment (${j.lines.length} lines)`
          : `Aligned ${j.lines.length} lines via ${j.model}`,
        kind: "ok",
      });
    };

    // Try streaming first.
    try {
      const resp = await fetch("/api/align/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ audioName: audio.name, lyrics }),
      });
      if (!resp.ok || !resp.body) {
        throw new Error(`stream init failed: ${resp.status}`);
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let lastEventName = "";
      let resolved = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        // SSE events separated by \n\n
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const rawEvent = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const lines = rawEvent.split("\n");
          let name = "";
          let dataStr = "";
          for (const ln of lines) {
            if (ln.startsWith("event: ")) name = ln.slice(7).trim();
            else if (ln.startsWith("data: ")) dataStr += ln.slice(6);
          }
          if (!name) name = lastEventName;
          lastEventName = name;
          if (!dataStr) continue;
          let data: any;
          try { data = JSON.parse(dataStr); } catch { continue; }

          if (name === "start") {
            setBusy(`Syncing lyrics...`);
          } else if (name === "progress") {
            const pct = data.percent ?? 0;
            const resumed = data.resumed ? " (cached)" : "";
            setBusy(`Syncing lyrics... chunk ${data.completed}/${data.total}${resumed} (${pct}%)`);
            setAlignProgress({
              completed: data.completed,
              total: data.total,
              percent: pct,
              fromCache: data.resumed,
            });
          } else if (name === "result") {
            resolved = true;
            finishWith(data.alignment, !!data.fromCache);
          } else if (name === "error") {
            throw new Error(data.message ?? "align stream error");
          }
        }
      }
      if (resolved) {
        setAlignProgress(null);
        setBusy(null);
        return;
      }
      // Stream ended without a result event — fall through to JSON fallback.
      throw new Error("stream ended without result");
    } catch (streamErr: any) {
      // Fall back to plain JSON POST (still chunked + cached server-side).
      setBusy("Falling back to batch sync (this can take a while)...");
      try {
        const r = await fetch("/api/align", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ audioName: audio.name, lyrics }),
        });
        const j = (await r.json()) as AlignmentResult & { error?: string; fromCache?: boolean };
        if (!r.ok) throw new Error(j.error ?? "align failed");
        finishWith(j, !!j.fromCache);
      } catch (e: any) {
        setStatus({ msg: e?.message ?? String(e), kind: "err" });
      } finally {
        setAlignProgress(null);
        setBusy(null);
      }
      return;
    }
    setAlignProgress(null);
    setBusy(null);
  }, [audio, lyrics, setAlignment, setBusy, setStatus, setAlignProgress]);

  // ===== Render (Publish) =====
  const [renderPct, setRenderPct] = useState(0);
  const [renderingMode, setRenderingMode] = useState<RenderMode | null>(null);
  const runRender = useCallback(
    async (mode: RenderMode) => {
      if (!audio || !image || !alignment || !aspect) {
        setStatus({
          msg: "Need audio + image + alignment + aspect",
          kind: "err",
        });
        return;
      }
      setBusy(
        mode === "draft"
          ? "Rendering Draft (ffmpeg)..."
          : "Rendering Publish (ffmpeg, this can take minutes)...",
      );
      setRenderingMode(mode);
      setStatus({ msg: "", kind: "" });
      setRenderPct(0);
      try {
        // Both draft and publish render server-side via ffmpeg with SSE
        // progress. Draft uses faster encoder settings (CRF 32, ultrafast,
        // quarter-res) so it finishes in a fraction of realtime.
        const resp = await fetch("/api/render", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify({
            audioName: audio.name,
            imageName: image.name,
            aspect: aspect.ratio,
            alignment,
            preset: presetCfg,
            mode,
            title: title.trim() || undefined,
            titleDuration,
          }),
        });
        // If server didn't upgrade to SSE (e.g. error before stream), fall back to JSON.
        if (!resp.ok || !resp.body || !resp.headers.get("Content-Type")?.includes("text/event-stream")) {
          const j = (await resp.json()) as RenderResult & { error?: string };
          if (!resp.ok) throw new Error(j.error ?? "render failed");
          if (mode === "draft") setDraftOut(j); else setPublishOut(j);
          setViewMode(mode);
          setStatus({
            msg: `${mode === "draft" ? "Draft" : "Publish"} rendered`,
            kind: "ok",
          });
          return;
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let result: RenderResult | null = null;
        let errMsg: string | null = null;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let sep: number;
          while ((sep = buf.indexOf("\n\n")) >= 0) {
            const rawEvent = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            const lines = rawEvent.split("\n");
            let name = "";
            let dataStr = "";
            for (const ln of lines) {
              if (ln.startsWith("event: ")) name = ln.slice(7).trim();
              else if (ln.startsWith("data: ")) dataStr += ln.slice(6);
            }
            if (!name || !dataStr) continue;
            let data: any;
            try { data = JSON.parse(dataStr); } catch { continue; }
            if (name === "progress") {
              const pct = data.pct ?? 0;
              setRenderPct(pct);
              setBusy(`Rendering ${mode === "draft" ? "Draft" : "Publish"}... ${pct}%`);
            } else if (name === "result") {
              result = data as RenderResult;
            } else if (name === "error") {
              errMsg = data.message ?? "render failed";
            }
          }
        }
        if (errMsg) throw new Error(errMsg);
        if (!result) throw new Error("render stream ended without result");
        if (mode === "draft") setDraftOut(result); else setPublishOut(result);
        setViewMode(mode);
        setStatus({
          msg: `${mode === "draft" ? "Draft" : "Publish"} rendered`,
          kind: "ok",
        });
      } catch (e: any) {
        setStatus({ msg: e?.message ?? String(e), kind: "err" });
      } finally {
        setBusy(null);
        setRenderPct(0);
        setRenderingMode(null);
      }
    },
    [audio, image, alignment, aspect, presetCfg, title, titleDuration, setDraftOut, setPublishOut, setBusy, setStatus],
  );

  // ===== Split =====
  const runSplit = useCallback(async () => {
    if (!splitSource) {
      setStatus({ msg: "Render a video first", kind: "err" });
      return;
    }
    setBusy(`Splitting into ${segDur}s segments...`);
    setStatus({ msg: "", kind: "" });
    try {
      const r = await fetch("/api/split", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inputName: splitSource.outputName,
          segmentDuration: segDur,
          outputFolder: `split_${splitSource.outputName.replace(/\.[^.]+$/, "")}_${segDur}s`,
        }),
      });
      const j = (await r.json()) as SplitResult & { error?: string };
      if (!r.ok) throw new Error(j.error ?? "split failed");
      setSplitOut(j);
      setStatus({ msg: `Split into ${j.count} segments`, kind: "ok" });
    } catch (e: any) {
      setStatus({ msg: e?.message ?? String(e), kind: "err" });
    } finally {
      setBusy(null);
    }
  }, [splitSource, segDur, setSplitOut, setBusy, setStatus]);

  // MobileLayout needs alignProgress state — already declared above.

  return (
    <>
      {/* Mobile layout — hidden on desktop via CSS */}
      {isMobile && (
        <MobileLayout
          mounted={mounted}
          audio={audio}
          image={image}
          lyrics={lyrics}
          title={title}
          titleDuration={titleDuration}
          aspect={aspect}
          presetCfg={presetCfg}
          alignment={alignment}
          segDur={segDur}
          draftOut={draftOut}
          publishOut={publishOut}
          viewMode={viewMode}
          setViewMode={setViewMode}
          splitOut={splitOut}
          busy={busy}
          status={status}
          alignProgress={alignProgress}
          renderPct={renderPct}
          renderingMode={renderingMode}
          setAudio={setAudio}
          setImage={setImage}
          setLyrics={setLyrics}
          setTitle={setTitle}
          setTitleDuration={setTitleDuration}
          setAspect={setAspect}
          setPresetCfg={setPresetCfg}
          setAlignment={setAlignment}
          setSegDur={setSegDur}
          setDraftOut={setDraftOut}
          setPublishOut={setPublishOut}
          setSplitOut={setSplitOut}
          setBusy={setBusy}
          setStatus={setStatus}
          setAlignProgress={setAlignProgress}
          setRenderPct={setRenderPct}
          undoStack={undoStack}
          redoStack={redoStack}
          updateAlignment={updateAlignment}
          undoAlignment={undoAlignment}
          redoAlignment={redoAlignment}
          reorderLines={reorderLines}
          setUndoStack={setUndoStack}
          setRedoStack={setRedoStack}
          runAlign={runAlign}
          runRender={runRender}
          runSplit={runSplit}
          upload={upload}
          askConfirm={askConfirm}
          setCanvas={setCanvas}
          setAudioEl={setAudioEl}
          previewWrapRef={previewWrapRef}
          timelineRef={timelineRef}
          rendererRef={rendererRef}
          previewTime={previewTime}
          isPlaying={isPlaying}
          activeLine={activeLine}
          totalDur={totalDur}
          togglePlay={togglePlay}
          seekTo={seekTo}
        />
      )}
      {/* Desktop layout — hidden on mobile via CSS */}
      <div className="app">

      {/* ===== Column 1: Inputs (full height) ===== */}
      <div className="col-inputs">
        <div className="panel panel-fill">
          <div className="product-identity">
            <span>Console</span>
            <h1>Whispering Lyrics</h1>
          </div>
          <div className="stack">
            <div>
              <div className="field-label">Audio file (mp3/wav/m4a...)</div>
              <label className={`file-upload ${mounted && audio ? "has-file" : ""}`}>
                <input
                  type="file"
                  accept="audio/*"
                  onChange={(e) => onFile(e, "audio")}
                />
                <span className="file-upload-text">
                  {mounted && audio ? (audio.displayName ?? audio.name) : "Choose audio file"}
                </span>
              </label>
            </div>
            <div>
              <div className="field-label">Background image</div>
              <label className={`file-upload ${mounted && image ? "has-file" : ""}`}>
                <input
                  type="file"
                  accept="image/*"
                  onChange={(e) => onFile(e, "image")}
                />
                <span className="file-upload-text">
                  {mounted && image ? (image.displayName ?? image.name) : "Choose image file"}
                </span>
              </label>
            </div>
            <div className="title-block">
              <label>Title</label>
              <div className="title-row-inline">
                <input
                  type="text"
                  value={mounted ? title : ""}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Song title (optional)"
                />
                <div className="title-duration-mini" title="Title display duration (seconds)">
                  <input
                    type="number"
                    min={1}
                    max={60}
                    step={1}
                    value={mounted ? titleDuration : 10}
                    onChange={(e) => setTitleDuration(Math.max(1, Math.min(60, Number(e.target.value) || 10)))}
                  />
                  <span>s</span>
                </div>
              </div>
            </div>
            <div className="lyrics-block">
              <label>Lyrics (one line per row)</label>
              <textarea
                className="lyrics-input"
                value={mounted ? lyrics : ""}
                onChange={(e) => setLyrics(e.target.value)}
                placeholder={"Verse line 1\nVerse line 2\n..."}
              />
            </div>
            <div>
              <label>Aspect ratio (auto-inferred from image)</label>
              <select
                value={aspect?.ratio ?? "16:9"}
                onChange={(e) => {
                  const r = e.target.value as AspectInfo["ratio"];
                  const found = ASPECT_PRESETS[r];
                  setAspect(found ?? aspect);
                }}
              >
                <option value="16:9">16:9 Landscape</option>
                <option value="9:16">9:16 Vertical (Reels/Shorts/Status)</option>
                <option value="1:1">1:1 Square (Instagram)</option>
                <option value="4:5">4:5 Portrait (IG Feed)</option>
                <option value="21:9">21:9 Ultrawide (Cinematic)</option>
              </select>
            </div>
            <div className="btn-row-sync">
              <button
                className="btn-sync primary"
                onClick={runAlign}
                disabled={!!busy || !(mounted && audio)}
              >
                {busy && /^(Starting|Syncing|Falling|No lyrics|Running)/.test(busy) ? (
                  <>
                    <span className="spinner" />
                    <span>{busy}</span>
                  </>
                ) : mounted && alignment && alignment.model !== "manual"
                  ? "Resync lyrics"
                  : "Sync lyrics"}
              </button>
              <button
                className="btn-clear danger"
                onClick={() => {
                  askConfirm(
                    "Clear all saved state (lyrics, files, alignment, renders)? Uploaded files on disk are kept.",
                    () => {
                      setAudio(null);
                      setImage(null);
                      setLyrics("");
                      setTitle("");
                      setTitleDuration(10);
                      setAspect(null);
                      setPresetCfg(defaultPresetConfig("fade-center"));
                      setAlignment(null);
                      setDraftOut(null);
                      setPublishOut(null);
                      setViewMode("preview");
                      setSplitOut(null);
                      setSegDur(30);
                      setUndoStack([]);
                      setRedoStack([]);
                      rendererRef.current?.dispose();
                      rendererRef.current = null;
                      dismissConfirm();
                    },
                  );
                }}
              >
                Clear
              </button>
            </div>
            {alignProgress && (
              <div className="align-progress">
                <div className="align-progress-bar">
                  <div
                    className="align-progress-fill"
                    style={{ width: `${alignProgress.percent}%` }}
                  />
                </div>
                <div className="align-progress-text">
                  {alignProgress.completed}/{alignProgress.total} chunks
                  {alignProgress.fromCache ? " · cached" : ""}
                  {" · "}
                  {alignProgress.percent}%
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ===== Column 2: Timeline (full height) ===== */}
      <div className="col-timeline">
        <div className="panel panel-fill">
          <div className="timeline-header">
            <h2>Timeline</h2>
            {mounted && alignment && (
              <span className="line-count-badge">
                {activeLine
                  ? `Line ${alignment.lines.findIndex((l) => l.id === activeLine.id) + 1}/${alignment.lines.length}`
                  : `${alignment.lines.length} lines`}
              </span>
            )}
            {mounted && alignment && (
              <div className="undo-row">
                <button
                  className="undo-btn"
                  onClick={undoAlignment}
                  disabled={!undoStack.length}
                  title="Undo (Ctrl+Z)"
                >
                  ↶ Undo
                </button>
                <button
                  className="undo-btn"
                  onClick={redoAlignment}
                  disabled={!redoStack.length}
                  title="Redo (Ctrl+Shift+Z or Ctrl+Y)"
                >
                  ↷ Redo
                </button>
              </div>
            )}
          </div>
          {!(mounted && alignment) && (
            <div className="timeline-empty">No alignment yet. Paste lyrics above to build a default timeline, or run sync.</div>
          )}
          {mounted && alignment && (
            <div className="timeline timeline-fill" ref={timelineRef}>
              {alignment.lines.map((l, idx) => {
                const dur = l.end - l.start;
                const next = alignment.lines[idx + 1];
                const overlap = next ? l.end > next.start + 0.01 : false;
                const tooShort = dur < 0.5;
                return (
                <div
                  key={l.id}
                  className={`line ${activeLine?.id === l.id ? "active" : ""} ${l.fromTranscription ? "transcribed" : ""} ${overlap ? "overlap" : ""} ${dragIdx === idx ? "dragging" : ""} ${dragOverIdx === idx && dragIdx !== idx ? "drag-over" : ""}`}
                  title={l.fromTranscription ? "Filled from Whisper transcription (no matching lyric)" : undefined}
                  onClick={() => seekTo(l.start)}
                  draggable
                  onDragStart={(e) => { setDragIdx(idx); e.dataTransfer.effectAllowed = "move"; }}
                  onDragEnd={() => { setDragIdx(null); setDragOverIdx(null); }}
                  onDragOver={(e) => { e.preventDefault(); if (dragIdx !== null && dragIdx !== idx) setDragOverIdx(idx); }}
                  onDrop={(e) => { e.preventDefault(); if (dragIdx !== null) reorderLines(dragIdx, idx); setDragIdx(null); setDragOverIdx(null); }}
                >
                  <span className="t-grip" title="Drag to reorder">⠿</span>
                  <span
                    className="t-text"
                    title={l.text}
                    contentEditable
                    suppressContentEditableWarning
                    onBlur={(e) => {
                      const newText = e.currentTarget.textContent?.trim() || "";
                      if (newText && newText !== l.text) {
                        const newLines = alignment.lines.map((x, i) =>
                          i === idx ? { ...x, text: newText } : x,
                        );
                        updateAlignment({ ...alignment, lines: newLines });
                        setLyrics(newLines.map((x) => x.text).join("\n"));
                      } else {
                        e.currentTarget.textContent = l.text;
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        (e.target as HTMLElement).blur();
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.currentTarget.textContent = l.text;
                        (e.target as HTMLElement).blur();
                      }
                    }}
                  >
                    {l.text}
                  </span>
                  <div className="t-actions">
                    <button
                      className="t-icon-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        // Insert empty line below — no time manipulation.
                        // New line gets zero-duration at current line's end.
                        const newLine = { id: alignment.lines.length, text: "", start: l.end, end: l.end, fromTranscription: false };
                        const newLines = [...alignment.lines.slice(0, idx + 1), newLine, ...alignment.lines.slice(idx + 1)].map((x, i) => ({ ...x, id: i }));
                        updateAlignment({ ...alignment, lines: newLines });
                        setLyrics(newLines.map((x) => x.text).join("\n"));
                      }}
                      title="Insert empty line below"
                    >
                      +
                    </button>
                    <button
                      className="t-icon-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        // Duplicate text only — same times as original.
                        const dup = { ...l, id: alignment.lines.length };
                        const newLines = [...alignment.lines.slice(0, idx + 1), dup, ...alignment.lines.slice(idx + 1)].map((x, i) => ({ ...x, id: i }));
                        updateAlignment({ ...alignment, lines: newLines });
                        setLyrics(newLines.map((x) => x.text).join("\n"));
                      }}
                      title="Duplicate line"
                    >
                      ⧉
                    </button>
                    {idx < alignment.lines.length - 1 && (
                      <button
                        className="t-icon-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          // Merge text with next line — keep current times.
                          const next = alignment.lines[idx + 1];
                          const merged = { ...l, text: `${l.text} ${next.text}` };
                          const newLines = [...alignment.lines.slice(0, idx), merged, ...alignment.lines.slice(idx + 2)].map((x, i) => ({ ...x, id: i }));
                          updateAlignment({ ...alignment, lines: newLines });
                          setLyrics(newLines.map((x) => x.text).join("\n"));
                        }}
                        title="Merge text with next line"
                      >
                        ⇣
                      </button>
                    )}
                    <button
                      className="t-del"
                      onClick={(e) => {
                        e.stopPropagation();
                        const newLines = alignment.lines
                          .filter((_, i) => i !== idx)
                          .map((x, i) => ({ ...x, id: i }));
                        const newLyrics = newLines.map((x) => x.text).join("\n");
                        updateAlignment({ ...alignment, lines: newLines });
                        setLyrics(newLyrics);
                      }}
                      title="Delete this line"
                    >
                      ×
                    </button>
                  </div>
                  <div className="t-times" onClick={(e) => e.stopPropagation()}>
                    <input
                      className="t-time-input"
                      type="text"
                      inputMode="numeric"
                      defaultValue={fmt(l.start)}
                      key={`s-${l.id}-${l.start}`}
                      onBlur={(e) => {
                        const v = parseTime(e.target.value);
                        if (v != null && v !== l.start) {
                          updateAlignment({
                            ...alignment,
                            lines: alignment.lines.map((x, i) =>
                              i === idx ? { ...x, start: v } : x,
                            ),
                          });
                        } else {
                          e.target.value = fmt(l.start);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLElement).blur(); }
                        if (e.key === "Escape") { e.preventDefault(); e.currentTarget.value = fmt(l.start); (e.target as HTMLElement).blur(); }
                      }}
                      title="Start time (m:ss or seconds)"
                    />
                    <span className="t-sep">→</span>
                    <input
                      className="t-time-input"
                      type="text"
                      inputMode="numeric"
                      defaultValue={fmt(l.end)}
                      key={`e-${l.id}-${l.end}`}
                      onBlur={(e) => {
                        const v = parseTime(e.target.value);
                        if (v != null && v !== l.end) {
                          updateAlignment({
                            ...alignment,
                            lines: alignment.lines.map((x, i) =>
                              i === idx ? { ...x, end: v } : x,
                            ),
                          });
                        } else {
                          e.target.value = fmt(l.end);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLElement).blur(); }
                        if (e.key === "Escape") { e.preventDefault(); e.currentTarget.value = fmt(l.end); (e.target as HTMLElement).blur(); }
                      }}
                      title="End time (m:ss or seconds)"
                    />
                    <span className={`t-dur ${tooShort ? "warn" : ""}`} title={tooShort ? "Line shorter than 0.5s" : "Duration"}>
                      {dur.toFixed(1)}s
                    </span>
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* ===== Column 3: Preview (top 50%) + Preset/Render (bottom 50%) ===== */}
      <div className="col-stage">
        <div className="panel panel-preview">
          <div className="preview-header">
            <div className="preview-tabs">
              <button
                className={`preview-tab ${viewMode === "preview" ? "active" : ""}`}
                onClick={() => setViewMode("preview")}
              >
                Preview
              </button>
              <button
                className={`preview-tab ${viewMode === "draft" ? "active" : ""} ${mounted && draftOut ? "has-render" : ""}`}
                onClick={() => mounted && draftOut && setViewMode("draft")}
                disabled={!(mounted && draftOut)}
                title={mounted && draftOut ? `${draftOut.width}×${draftOut.height} · ${(draftOut.sizeBytes / 1e6).toFixed(1)}MB` : "No draft rendered yet"}
              >
                Draft
              </button>
              <button
                className={`preview-tab ${viewMode === "publish" ? "active" : ""} ${mounted && publishOut ? "has-render" : ""}`}
                onClick={() => mounted && publishOut && setViewMode("publish")}
                disabled={!(mounted && publishOut)}
                title={mounted && publishOut ? `${publishOut.width}×${publishOut.height} · ${(publishOut.sizeBytes / 1e6).toFixed(1)}MB` : "No publish rendered yet"}
              >
                Publish
              </button>
            </div>
            {mounted && renderOut && (
              <div className="preview-meta">
                {renderOut.width}×{renderOut.height} · {(renderOut.sizeBytes / 1e6).toFixed(1)}MB
              </div>
            )}
            {mounted && renderOut && (
              <div className="preview-header-actions">
                <a
                  className="pc-download"
                  href={renderOut.outputUrl}
                  download={renderOut.outputName}
                  title={`Download ${renderOut.outputName}`}
                >
                  ↓ Download
                </a>
              </div>
            )}
          </div>
          <div className="preview-wrap" ref={previewWrapRef}>
            {mounted && renderOut ? (
              <video
                key={renderOut.outputUrl}
                src={renderOut.outputUrl}
                controls
                autoPlay
                className="preview-video"
              />
            ) : (
              <canvas ref={setCanvas} />
            )}
            {!(mounted && renderOut) && (
            <div className="preview-controls">
              <button
                className="pc-btn"
                onClick={togglePlay}
                disabled={!(mounted && alignment)}
                title={isPlaying ? "Pause" : "Play"}
              >
                {isPlaying ? "❚❚" : "▶"}
              </button>
              <input
                className="pc-seek"
                type="range"
                min={0}
                max={totalDur || 0}
                step={0.1}
                value={Math.min(previewTime, totalDur || 0)}
                onChange={(e) => seekTo(Number(e.target.value))}
                disabled={!totalDur}
                title="Seek"
              />
              <span className="pc-time">
                {fmt(previewTime)} / {fmt(totalDur)}
              </span>
              <button
                className="pc-btn"
                onClick={toggleFullscreen}
                disabled={!(mounted && alignment)}
                title="Fullscreen"
              >
                ⛶
              </button>
            </div>
            )}
          </div>
          <audio
            ref={setAudioEl}
            src={mounted ? audio?.url : undefined}
            preload="auto"
            crossOrigin="anonymous"
          />
        </div>

        <div className="panel panel-bottom">
          <div className="bottom-merged">
            {/* Preset subsection — fills available space */}
            <div className="bottom-subsection preset-subsection">
              <div className="bottom-subsection-body">
                <PresetSection
                  cfg={mounted ? presetCfg : defaultPresetConfig("fade-center")}
                  onChange={setPresetCfg}
                  backgroundImageUrl={mounted ? image?.url : undefined}
                  aspect={mounted ? aspect : null}
                />
              </div>
            </div>
            {/* Render subsection — 30% right, elements stacked vertically */}
            <div className="bottom-subsection render-subsection">
              <div className="bottom-subsection-header">
                <h3>Render</h3>
              </div>
              <div className="bottom-subsection-body">
                <ColorTabs
                  cfg={mounted ? presetCfg : defaultPresetConfig("fade-center")}
                  onChange={setPresetCfg}
                />
                <div className="render-btn-row">
                  <button
                    onClick={() => runRender("draft")}
                    disabled={!!busy || !(mounted && alignment)}
                  >
                    {renderingMode === "draft" && renderPct > 0
                      ? `Rendering ${renderPct}%`
                      : "Draft (quick)"}
                  </button>
                  <button
                    className="primary"
                    onClick={() => runRender("publish")}
                    disabled={!!busy || !(mounted && alignment)}
                  >
                    {renderingMode === "publish" && renderPct > 0
                      ? `Rendering ${renderPct}%`
                      : "Publish (HQ)"}
                  </button>
                </div>
                {renderingMode && renderPct > 0 && renderPct < 100 && (
                  <div className="render-progress">
                    <div className="render-progress-bar">
                      <div className="render-progress-fill" style={{ width: `${renderPct}%` }} />
                    </div>
                    <div className="render-progress-text">{renderPct}%</div>
                  </div>
                )}
                {busy && !renderingMode && <div className="status">{busy}</div>}
                {status.msg && (
                  <div className={`status ${status.kind}`}>{status.msg}</div>
                )}
                <div className="split-section">
                  <label>Split for Status (s)</label>
                  <div className="split-row-inline">
                    <input
                      type="number"
                      min={5}
                      max={120}
                      value={mounted ? segDur : 30}
                      onChange={(e) =>
                        setSegDur(Math.max(5, Math.min(120, Number(e.target.value))))
                      }
                    />
                    <button onClick={runSplit} disabled={!!busy || !(mounted && splitSource)}>
                      Split
                    </button>
                  </div>
                  <div className="split-presets">
                    {[15, 30, 60].map((s) => (
                      <button
                        key={s}
                        onClick={() => setSegDur(s)}
                        className={`split-chip ${segDur === s ? "active" : ""}`}
                      >
                        {s}s
                      </button>
                    ))}
                  </div>
                  {mounted && splitOut && (
                    <>
                      <span className="chip">
                        {splitOut.count} segments in /outputs/{splitOut.folder}/
                      </span>
                      <div className="seg-list">
                        {splitOut.segments.map((s) => (
                          <div key={s.name}>
                            <a href={s.url} download={s.name}>
                              {s.name}
                            </a>{" "}
                            <span className="chip">
                              {s.duration.toFixed(1)}s ·{" "}
                              {(s.sizeBytes / 1e6).toFixed(1)}MB
                            </span>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
      {confirmState && (
        <div className="modal-backdrop" onClick={dismissConfirm}>
          <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="modal-body">{confirmState.message}</div>
            <div className="modal-actions">
              <button className="modal-btn" onClick={dismissConfirm}>Cancel</button>
              <button
                className="modal-btn modal-btn-danger"
                onClick={() => {
                  confirmState.onConfirm();
                  dismissConfirm();
                }}
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function fmt(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const frac = s - Math.floor(s);
  // Show tenths only when value isn't a whole second (lets users see/edit precision).
  if (frac > 0) {
    const tenths = Math.floor(frac * 10);
    return `${m}:${String(sec).padStart(2, "0")}.${tenths}`;
  }
  return `${m}:${String(sec).padStart(2, "0")}`;
}

// Parse "m:ss", "m:ss.s", or plain seconds into a number. Returns null if invalid.
function parseTime(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  // m:ss or m:ss.s
  const m = t.match(/^(\d+):(\d{1,2})(?:\.(\d+))?$/);
  if (m) {
    const min = parseInt(m[1], 10);
    const sec = parseInt(m[2], 10);
    const frac = m[3] ? parseInt(m[3], 10) / Math.pow(10, m[3].length) : 0;
    return min * 60 + sec + frac;
  }
  // plain seconds (int or float)
  const n = Number(t);
  if (!isNaN(n) && n >= 0) return n;
  return null;
}
