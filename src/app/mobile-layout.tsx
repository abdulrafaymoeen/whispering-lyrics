"use client";

import { useEffect, useRef, useState } from "react";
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
import { PresetSection, ColorInput, PresetPreview } from "./preset-section";
import { usePreview } from "@/lib/use-preview";

interface UploadedFile {
  name: string;
  displayName?: string;
  url: string;
  aspect?: AspectInfo;
}

interface MobileLayoutProps {
  mounted: boolean;
  // Inputs
  audio: UploadedFile | null;
  image: UploadedFile | null;
  lyrics: string;
  title: string;
  titleDuration: number;
  aspect: AspectInfo | null;
  presetCfg: PresetConfig;
  alignment: AlignmentResult | null;
  segDur: number;
  draftOut: RenderResult | null;
  publishOut: RenderResult | null;
  viewMode: "preview" | "draft" | "publish";
  setViewMode: (v: "preview" | "draft" | "publish") => void;
  splitOut: SplitResult | null;
  busy: string | null;
  status: { msg: string; kind: "ok" | "err" | "" };
  alignProgress: { completed: number; total: number; percent: number; fromCache?: boolean } | null;
  renderPct: number;
  renderingMode: RenderMode | null;
  // Setters
  setAudio: (v: UploadedFile | null) => void;
  setImage: (v: UploadedFile | null) => void;
  setLyrics: (v: string) => void;
  setTitle: (v: string) => void;
  setTitleDuration: (v: number) => void;
  setAspect: (v: AspectInfo | null) => void;
  setPresetCfg: (v: PresetConfig) => void;
  setAlignment: (v: AlignmentResult | null) => void;
  setSegDur: (v: number) => void;
  setDraftOut: (v: RenderResult | null) => void;
  setPublishOut: (v: RenderResult | null) => void;
  setSplitOut: (v: SplitResult | null) => void;
  setBusy: (v: string | null) => void;
  setStatus: (v: { msg: string; kind: "ok" | "err" | "" }) => void;
  setAlignProgress: (v: { completed: number; total: number; percent: number; fromCache?: boolean } | null) => void;
  setRenderPct: (v: number) => void;
  // Undo/redo
  undoStack: AlignmentResult[];
  redoStack: AlignmentResult[];
  updateAlignment: (next: AlignmentResult | ((prev: AlignmentResult | null) => AlignmentResult)) => void;
  undoAlignment: () => void;
  redoAlignment: () => void;
  reorderLines: (from: number, to: number) => void;
  setUndoStack: (v: AlignmentResult[]) => void;
  setRedoStack: (v: AlignmentResult[]) => void;
  // Actions
  runAlign: () => void;
  runRender: (mode: RenderMode) => void;
  runSplit: () => void;
  upload: (file: File, kind: "audio" | "image") => void;
  askConfirm: (msg: string, onConfirm: () => void) => void;
  // Preview
  setCanvas: (el: HTMLCanvasElement | null) => void;
  setAudioEl: (el: HTMLAudioElement | null) => void;
  previewWrapRef: React.RefObject<HTMLDivElement | null>;
  timelineRef: React.RefObject<HTMLDivElement | null>;
  rendererRef: React.MutableRefObject<any>;
  previewTime: number;
  isPlaying: boolean;
  activeLine: { id: number } | null | undefined;
  totalDur: number;
  togglePlay: () => void;
  seekTo: (t: number) => void;
}

type Tab = "setup" | "timeline" | "preview" | "export";

// Fetch a URL as a File for sharing. Returns null on failure.
async function urlToFile(url: string, filename: string): Promise<File | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const blob = await r.blob();
    // Infer mime from extension
    const ext = filename.split(".").pop()?.toLowerCase() ?? "mp4";
    const mime =
      ext === "webm" ? "video/webm" :
      ext === "mp4" ? "video/mp4" :
      ext === "mov" ? "video/quicktime" :
      "video/mp4";
    return new File([blob], filename, { type: mime });
  } catch {
    return null;
  }
}

// Share a single file via Web Share API. Falls back to download.
async function shareFile(url: string, filename: string, text: string): Promise<"shared" | "downloaded" | "failed"> {
  const file = await urlToFile(url, filename);
  if (!file) return "failed";
  // Check if Web Share API supports file sharing
  if (typeof navigator !== "undefined" && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], text });
      return "shared";
    } catch (e: any) {
      // User cancelled — not a failure
      if (e?.name === "AbortError") return "shared";
      // Other error — fall through to download
    }
  }
  // Fallback: trigger download
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return "downloaded";
  } catch {
    return "failed";
  }
}

export function MobileLayout(props: MobileLayoutProps) {
  const {
    mounted, audio, image, lyrics, title, titleDuration, aspect, presetCfg,
    alignment, segDur, draftOut, publishOut, viewMode, setViewMode, splitOut, busy, status, alignProgress, renderPct, renderingMode,
    setAudio, setImage, setLyrics, setTitle, setTitleDuration, setAspect,
    setPresetCfg, setAlignment, setSegDur, setDraftOut, setPublishOut, setSplitOut, setBusy,
    setStatus, setAlignProgress, setRenderPct,
    undoStack, redoStack, updateAlignment, undoAlignment, redoAlignment, reorderLines,
    setUndoStack, setRedoStack,
    runAlign, runRender, runSplit, upload, askConfirm,
  } = props;

  // Derived: render result for the active export view.
  const renderOut = viewMode === "draft" ? draftOut : viewMode === "publish" ? publishOut : null;
  // Split targets whichever render exists, regardless of viewMode.
  const splitSource = renderOut ?? draftOut ?? publishOut;

  const [tab, setTab] = useState<Tab>("setup");
  const [shareStatus, setShareStatus] = useState<string | null>(null);
  // Drag-to-reorder (touch)
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  // Swipe between tabs
  const touchStartX = useRef(0);
  const touchStartY = useRef(0);
  const tabs: Tab[] = ["setup", "timeline", "preview", "export"];

  // ===== Preview (shared hook — same as desktop) =====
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

  // Auto-switch to preview tab when alignment arrives
  useEffect(() => {
    if (mounted && alignment && alignment.model !== "manual" && tab === "setup") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTab("preview");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alignment?.model]);

  // After render completes, switch to Export tab where video playback lives.
  useEffect(() => {
    if (mounted && renderOut && tab !== "export") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTab("export");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderOut]);

  // When entering Export tab, default viewMode to whichever render exists.
  useEffect(() => {
    if (tab === "export" && viewMode === "preview") {
      if (draftOut) setViewMode("draft");
      else if (publishOut) setViewMode("publish");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const onFile = (e: React.ChangeEvent<HTMLInputElement>, kind: "audio" | "image") => {
    const f = e.target.files?.[0];
    if (f) upload(f, kind);
  };

  const handleShare = async (url: string, filename: string, label: string) => {
    setShareStatus(`Preparing ${label}...`);
    const result = await shareFile(url, filename, label);
    if (result === "shared") setShareStatus(null);
    else if (result === "downloaded") setShareStatus(`Downloaded ${filename}`);
    else setShareStatus(`Failed to share ${filename}`);
    setTimeout(() => setShareStatus(null), 3000);
  };

  const canShareFiles = typeof navigator !== "undefined" && !!navigator.canShare;

  return (
    <div className="m-app">
      <div className="product-identity">
        <span>Console</span>
        <h1>Whispering Lyrics</h1>
      </div>
      {/* Status bar (top) — shows busy / errors / share status */}
      {(busy || status.msg || shareStatus) && (
        <div className={`m-status-bar ${status.kind}`}>
          {shareStatus || busy || status.msg}
        </div>
      )}

      {/* ===== Tab content ===== */}
      <div className="m-content">
        {/* ----- Setup tab ----- */}
        {tab === "setup" && (
          <div className="m-tab m-tab-setup">
            <div className="m-field">
              <label className={`m-file-upload ${mounted && audio ? "has-file" : ""}`}>
                <input type="file" accept="audio/*" onChange={(e) => onFile(e, "audio")} />
                <span className="m-file-upload-text">
                  {mounted && audio ? (audio.displayName ?? audio.name) : "🎵 Choose audio file"}
                </span>
              </label>
            </div>
            <div className="m-field">
              <label className={`m-file-upload ${mounted && image ? "has-file" : ""}`}>
                <input type="file" accept="image/*" onChange={(e) => onFile(e, "image")} />
                <span className="m-file-upload-text">
                  {mounted && image ? (image.displayName ?? image.name) : "🖼 Choose background image"}
                </span>
              </label>
            </div>
            <div className="m-field">
              <div className="m-title-row">
                <input
                  type="text"
                  value={mounted ? title : ""}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Song title (optional)"
                />
                <div className="m-title-dur">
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
            <div className="m-field m-field-lyrics">
              <textarea
                className="m-lyrics"
                value={mounted ? lyrics : ""}
                onChange={(e) => setLyrics(e.target.value)}
                placeholder={"Lyrics — one line per row\nVerse line 1\nVerse line 2\n..."}
                rows={8}
              />
            </div>
            <div className="m-field">
              <select
                value={aspect?.ratio ?? "16:9"}
                onChange={(e) => {
                  const r = e.target.value as AspectInfo["ratio"];
                  setAspect(ASPECT_PRESETS[r] ?? aspect);
                }}
              >
                <option value="16:9">16:9 Landscape</option>
                <option value="9:16">9:16 Vertical (Reels/Shorts/Status)</option>
                <option value="1:1">1:1 Square (Instagram)</option>
                <option value="4:5">4:5 Portrait (IG Feed)</option>
                <option value="21:9">21:9 Ultrawide (Cinematic)</option>
              </select>
            </div>
            {alignProgress && (
              <div className="m-progress">
                <div className="m-progress-bar">
                  <div className="m-progress-fill" style={{ width: `${alignProgress.percent}%` }} />
                </div>
                <div className="m-progress-text">
                  {alignProgress.completed}/{alignProgress.total} chunks · {alignProgress.percent}%
                  {alignProgress.fromCache ? " · cached" : ""}
                </div>
              </div>
            )}
            <button
              className="m-btn m-btn-primary m-btn-block"
              onClick={runAlign}
              disabled={!!busy || !(mounted && audio)}
            >
              {busy && /^(Starting|Syncing|Falling|No lyrics|Running)/.test(busy) ? (
                <><span className="spinner" /><span>{busy}</span></>
              ) : alignment && alignment.model !== "manual"
                ? "Resync lyrics"
                : "Sync lyrics"}
            </button>
          </div>
        )}

        {/* ----- Timeline tab ----- */}
        {tab === "timeline" && (
          <div className="m-tab m-tab-timeline">
            <div className="m-tab-header">
              {mounted && alignment && (
                <span className="m-line-count">
                  {activeLine
                    ? `Line ${alignment.lines.findIndex((l) => l.id === activeLine.id) + 1}/${alignment.lines.length}`
                    : `${alignment.lines.length} lines`}
                </span>
              )}
              <div className="m-undo-row">
                <button className="m-undo-btn" onClick={undoAlignment} disabled={!undoStack.length} title="Undo">↶ Undo</button>
                <button className="m-undo-btn" onClick={redoAlignment} disabled={!redoStack.length} title="Redo">↷ Redo</button>
              </div>
            </div>
            {!(mounted && alignment) ? (
              <div className="m-empty">No alignment yet. Paste lyrics in Setup and run sync.</div>
            ) : (
              <div className="m-timeline" ref={timelineRef}>
                {alignment.lines.map((l, idx) => {
                  const dur = l.end - l.start;
                  const next = alignment.lines[idx + 1];
                  const overlap = next ? l.end > next.start + 0.01 : false;
                  const tooShort = dur < 0.5;
                  return (
                  <div
                    key={l.id}
                    className={`line ${activeLine?.id === l.id ? "active" : ""} ${l.fromTranscription ? "transcribed" : ""} ${overlap ? "overlap" : ""} ${dragIdx === idx ? "dragging" : ""} ${dragOverIdx === idx && dragIdx !== idx ? "drag-over" : ""}`}
                    onClick={() => seekTo(l.start)}
                    onTouchStart={(e) => {
                      // Long-press on grip initiates drag
                      const grip = (e.target as HTMLElement).closest(".t-grip");
                      if (!grip) return;
                      const touch = e.touches[0];
                      const startY = touch.clientY;
                      let timer: ReturnType<typeof setTimeout>;
                      timer = setTimeout(() => {
                        setDragIdx(idx);
                        // Haptic feedback if available
                        if (navigator.vibrate) navigator.vibrate(50);
                      }, 400);
                      const cancel = () => {
                        clearTimeout(timer);
                        document.removeEventListener("touchend", cancel);
                        document.removeEventListener("touchmove", cancel);
                      };
                      document.addEventListener("touchend", cancel, { once: true });
                      document.addEventListener("touchmove", function moveCancel() {
                        if (Math.abs(e.touches[0].clientY - startY) > 10) cancel();
                      }, { once: true });
                    }}
                    onTouchMove={(e) => {
                      if (dragIdx === null) return;
                      e.preventDefault();
                      const touch = e.touches[0];
                      const el = document.elementFromPoint(touch.clientX, touch.clientY);
                      const lineEl = el?.closest(".m-timeline .line");
                      if (lineEl) {
                        const lines = Array.from(lineEl.parentElement!.children);
                        const overIdx = lines.indexOf(lineEl);
                        if (overIdx !== dragIdx) setDragOverIdx(overIdx);
                      }
                    }}
                    onTouchEnd={(e) => {
                      if (dragIdx === null) return;
                      e.preventDefault();
                      if (dragOverIdx !== null && dragOverIdx !== dragIdx) {
                        reorderLines(dragIdx, dragOverIdx);
                      }
                      setDragIdx(null);
                      setDragOverIdx(null);
                    }}
                  >
                    <div className="t-row-top">
                      <span className="t-grip" title="Long-press to drag">⠿</span>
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
                    </div>
                    <div className="t-row-bottom" onClick={(e) => e.stopPropagation()}>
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
                        title="Start time"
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
                        title="End time"
                      />
                      <span className={`t-dur ${tooShort ? "warn" : ""}`} title={tooShort ? "Line shorter than 0.5s" : "Duration"}>
                        {dur.toFixed(1)}s
                      </span>
                      <button
                        className="t-icon-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          const newLine = { id: alignment.lines.length, text: "", start: l.end, end: l.end, fromTranscription: false };
                          const newLines = [...alignment.lines.slice(0, idx + 1), newLine, ...alignment.lines.slice(idx + 1)].map((x, i) => ({ ...x, id: i }));
                          updateAlignment({ ...alignment, lines: newLines });
                          setLyrics(newLines.map((x) => x.text).join("\n"));
                        }}
                        title="Insert empty line below"
                      >+</button>
                      <button
                        className="t-icon-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          const dup = { ...l, id: alignment.lines.length };
                          const newLines = [...alignment.lines.slice(0, idx + 1), dup, ...alignment.lines.slice(idx + 1)].map((x, i) => ({ ...x, id: i }));
                          updateAlignment({ ...alignment, lines: newLines });
                          setLyrics(newLines.map((x) => x.text).join("\n"));
                        }}
                        title="Duplicate line"
                      >⧉</button>
                      {idx < alignment.lines.length - 1 && (
                        <button
                          className="t-icon-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            const next = alignment.lines[idx + 1];
                            const merged = { ...l, text: `${l.text} ${next.text}` };
                            const newLines = [...alignment.lines.slice(0, idx), merged, ...alignment.lines.slice(idx + 2)].map((x, i) => ({ ...x, id: i }));
                            updateAlignment({ ...alignment, lines: newLines });
                            setLyrics(newLines.map((x) => x.text).join("\n"));
                          }}
                          title="Merge text with next line"
                        >⇣</button>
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
                        title="Delete"
                      >×</button>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
            <button
              className="m-btn m-btn-danger m-btn-block m-clear-all"
              onClick={() => {
                askConfirm(
                  "Clear all saved state? Uploaded files on disk are kept.",
                  () => {
                    setAudio(null); setImage(null); setLyrics(""); setTitle("");
                    setTitleDuration(10); setAspect(null);
                    setPresetCfg(defaultPresetConfig("fade-center"));
                    setAlignment(null); setDraftOut(null); setPublishOut(null); setViewMode("preview"); setSplitOut(null);
                    setSegDur(30); setUndoStack([]); setRedoStack([]);
                    rendererRef.current?.dispose();
                    rendererRef.current = null;
                  },
                );
              }}
            >
              Clear all
            </button>
          </div>
        )}

        {/* ----- Preview tab ----- */}
        {tab === "preview" && (
          <div className="m-tab m-tab-preview">
            <div className="m-preview-wrap" ref={previewWrapRef}>
              <canvas ref={setCanvas} />
            </div>
            <div className="m-preview-controls">
              <button className="m-pc-btn" onClick={togglePlay} disabled={!(mounted && alignment)} title={isPlaying ? "Pause" : "Play"}>
                {isPlaying ? "❚❚" : "▶"}
              </button>
              <input
                className="m-pc-seek"
                type="range"
                min={0}
                max={totalDur || 0}
                step={0.1}
                value={Math.min(previewTime, totalDur || 0)}
                onChange={(e) => seekTo(Number(e.target.value))}
                disabled={!totalDur}
              />
              <span className="m-pc-time">{fmt(previewTime)} / {fmt(totalDur)}</span>
            </div>
            {/* Horizontal preset carousel with visual previews */}
            <div className="m-preset-carousel">
              {PRESETS.map((p) => {
                const pCfg = defaultPresetConfig(p.id);
                const params: Record<string, number | string> = {};
                p.params.forEach((pr) => (params[pr.key] = pr.default));
                return (
                  <button
                    key={p.id}
                    className={`m-preset-card ${presetCfg.presetId === p.id ? "active" : ""}`}
                    onClick={() => setPresetCfg(pCfg)}
                  >
                    <PresetPreview
                      preset={p}
                      params={params}
                      width={140}
                      height={80}
                      animate={presetCfg.presetId === p.id}
                    />
                    <span className="m-preset-card-label">{p.name}</span>
                  </button>
                );
              })}
            </div>
            {/* Color + font controls collapsed */}
            <details className="m-style-details">
              <summary>Colors & font</summary>
              <div className="m-style-body">
                <ColorTabsMobile cfg={presetCfg} onChange={setPresetCfg} />
                <PresetSection
                  cfg={mounted ? presetCfg : defaultPresetConfig("fade-center")}
                  onChange={setPresetCfg}
                  backgroundImageUrl={mounted ? image?.url : undefined}
                  aspect={mounted ? aspect : null}
                />
              </div>
            </details>
            <audio ref={setAudioEl} src={mounted ? audio?.url : undefined} preload="auto" crossOrigin="anonymous" />
          </div>
        )}

        {/* ----- Export tab ----- */}
        {tab === "export" && (
          <div className="m-tab m-tab-export">
            {/* Rendered video playback at top — always show space */}
            <div className="m-render-playback">
              {mounted && (draftOut || publishOut) ? (
                <>
                <div className="m-render-tabs">
                  <button
                    className={`m-render-tab ${viewMode === "draft" ? "active" : ""}`}
                    onClick={() => setViewMode("draft")}
                    disabled={!(mounted && draftOut)}
                  >
                    Draft{draftOut && ` · ${(draftOut.sizeBytes / 1e6).toFixed(1)}MB`}
                  </button>
                  <button
                    className={`m-render-tab ${viewMode === "publish" ? "active" : ""}`}
                    onClick={() => setViewMode("publish")}
                    disabled={!(mounted && publishOut)}
                  >
                    Publish{publishOut && ` · ${(publishOut.sizeBytes / 1e6).toFixed(1)}MB`}
                  </button>
                </div>
                {renderOut && (
                  <>
                    <div className="m-preview-wrap">
                      <video
                        key={renderOut.outputUrl}
                        src={renderOut.outputUrl}
                        controls
                        playsInline
                        className="m-preview-video"
                      />
                    </div>
                    <button
                      className="m-btn m-btn-primary m-btn-block"
                      onClick={() => handleShare(renderOut.outputUrl, renderOut.outputName, `Lyric video — ${title || "untitled"}`)}
                    >
                      {canShareFiles ? "Share video" : "Download video"}
                    </button>
                  </>
                )}
                </>
              ) : (
                <div className="m-render-placeholder">
                  {renderingMode && renderPct > 0
                    ? `Rendering ${renderPct}%…`
                    : "Render a video to see preview here"}
                </div>
              )}
            </div>
            {renderingMode && renderPct > 0 && renderPct < 100 && (
              <div className="m-progress">
                <div className="m-progress-bar">
                  <div className="m-progress-fill" style={{ width: `${renderPct}%` }} />
                </div>
                <div className="m-progress-text">{renderPct}%</div>
              </div>
            )}
            {/* Render buttons — inline, pushed to bottom */}
            <div className="m-export-buttons">
              <button
                className="m-btn"
                onClick={() => runRender("draft")}
                disabled={!!busy || !(mounted && alignment)}
              >
                {renderingMode === "draft" && renderPct > 0
                  ? `Rendering ${renderPct}%`
                  : "Draft (quick)"}
              </button>
              <button
                className="m-btn m-btn-primary"
                onClick={() => runRender("publish")}
                disabled={!!busy || !(mounted && alignment)}
              >
                {renderingMode === "publish" && renderPct > 0
                  ? `Rendering ${renderPct}%`
                  : "Publish (HQ)"}
              </button>
            </div>
            {/* Split section — below export buttons */}
            <div className="m-split-section">
              <div className="m-split-row">
                <input
                  type="number"
                  min={5}
                  max={120}
                  value={mounted ? segDur : 30}
                  onChange={(e) => setSegDur(Math.max(5, Math.min(120, Number(e.target.value))))}
                />
                <span>s per segment</span>
                <button
                  className="m-btn"
                  onClick={runSplit}
                  disabled={!!busy || !(mounted && splitSource)}
                >
                  Split
                </button>
              </div>
              <div className="m-split-chips">
                {[15, 30, 60].map((s) => (
                  <button
                    key={s}
                    className={`m-split-chip ${segDur === s ? "active" : ""}`}
                    onClick={() => setSegDur(s)}
                  >
                    {s}s
                  </button>
                ))}
              </div>
              {mounted && splitOut && (
                <div className="m-segments">
                  <div className="m-segments-header">
                    {splitOut.count} segments — tap Share to post each to your Status
                  </div>
                  {splitOut.segments.map((s, i) => (
                    <div key={s.name} className="m-segment">
                      <div className="m-seg-info">
                        <div className="m-seg-name">Part {i + 1}</div>
                        <div className="m-seg-meta">{s.duration.toFixed(1)}s · {(s.sizeBytes / 1e6).toFixed(1)}MB</div>
                      </div>
                      <button
                        className="m-btn m-btn-share"
                        onClick={() => handleShare(s.url, s.name, `Lyric video part ${i + 1}`)}
                      >
                        {canShareFiles ? "Share" : "Save"}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ===== Bottom tab bar ===== */}
      <nav
        className="m-tabbar"
        onTouchStart={(e) => {
          touchStartX.current = e.touches[0].clientX;
          touchStartY.current = e.touches[0].clientY;
        }}
        onTouchEnd={(e) => {
          const dx = e.changedTouches[0].clientX - touchStartX.current;
          const dy = e.changedTouches[0].clientY - touchStartY.current;
          if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 2) return;
          const curIdx = tabs.indexOf(tab);
          if (dx > 0 && curIdx > 0) setTab(tabs[curIdx - 1]);
          else if (dx < 0 && curIdx < tabs.length - 1) setTab(tabs[curIdx + 1]);
        }}
      >
        <button
          className={`m-tab-btn ${tab === "setup" ? "active" : ""}`}
          onClick={() => setTab("setup")}
        >
          <span className="m-tab-icon">⚙</span>
          <span className="m-tab-label">Setup</span>
        </button>
        <button
          className={`m-tab-btn ${tab === "timeline" ? "active" : ""}`}
          onClick={() => setTab("timeline")}
        >
          <span className="m-tab-icon">☰</span>
          <span className="m-tab-label">Timeline</span>
        </button>
        <button
          className={`m-tab-btn ${tab === "preview" ? "active" : ""}`}
          onClick={() => setTab("preview")}
          disabled={!alignment}
        >
          <span className="m-tab-icon">▶</span>
          <span className="m-tab-label">Preview</span>
        </button>
        <button
          className={`m-tab-btn ${tab === "export" ? "active" : ""}`}
          onClick={() => setTab("export")}
          disabled={!alignment}
        >
          <span className="m-tab-icon">↗</span>
          <span className="m-tab-label">Export</span>
        </button>
      </nav>
    </div>
  );
}

// Inline ColorTabs for mobile — same logic as desktop but compact layout.
function ColorTabsMobile({ cfg, onChange }: { cfg: PresetConfig; onChange: (c: PresetConfig) => void }) {
  const [tab, setTab] = useState<"text" | "second">("text");
  const preset = getPreset(cfg.presetId);
  const secondParam = preset.params.find((p) => p.type === "color" && p.key !== "color");
  const secondLabel = secondParam ? secondParam.label.replace(/ color$/i, "") : null;
  const secondKey = secondParam?.key;
  const textValue = String(cfg.params.color ?? "#ffffff");
  const secondValue = secondKey ? String(cfg.params[secondKey] ?? secondParam?.default ?? "#000000") : "#000000";

  return (
    <div className="m-color-section">
      <div className="color-tabs">
        <button className={`color-tab ${tab === "text" ? "active" : ""}`} onClick={() => setTab("text")}>Text</button>
        {secondLabel && secondKey && (
          <button className={`color-tab ${tab === "second" ? "active" : ""}`} onClick={() => setTab("second")}>{secondLabel}</button>
        )}
      </div>
      {tab === "text" ? (
        <ColorInput value={textValue} onChange={(v) => onChange({ ...cfg, params: { ...cfg.params, color: v } })} />
      ) : secondKey ? (
        <ColorInput value={secondValue} onChange={(v) => onChange({ ...cfg, params: { ...cfg.params, [secondKey]: v } })} />
      ) : null}
    </div>
  );
}

function fmt(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const frac = s - Math.floor(s);
  if (frac > 0) {
    const tenths = Math.floor(frac * 10);
    return `${m}:${String(sec).padStart(2, "0")}.${tenths}`;
  }
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function parseTime(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  const m = t.match(/^(\d+):(\d{1,2})(?:\.(\d+))?$/);
  if (m) {
    const min = parseInt(m[1], 10);
    const sec = parseInt(m[2], 10);
    const frac = m[3] ? parseInt(m[3], 10) / Math.pow(10, m[3].length) : 0;
    return min * 60 + sec + frac;
  }
  const n = Number(t);
  if (!isNaN(n) && n >= 0) return n;
  return null;
}
