"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  AspectInfo,
  Preset,
  PresetConfig,
  PresetParamSpec,
} from "@/types";
import {
  PRESETS,
  ASPECT_PRESETS,
  defaultPresetConfig,
  getPreset,
} from "@/lib/presets";

// ===== Font catalog =====
interface FontEntry {
  label: string;
  value: string; // CSS font-family value
  category: "Sans" | "Serif" | "Mono" | "Display" | "Script" | "Condensed";
}

const FONT_CATALOG: FontEntry[] = [
  { label: "Inter", value: "Inter, system-ui, sans-serif", category: "Sans" },
  { label: "Poppins", value: "Poppins, sans-serif", category: "Sans" },
  { label: "Montserrat", value: "Montserrat, sans-serif", category: "Sans" },
  { label: "Arial", value: "Arial, sans-serif", category: "Sans" },
  { label: "Verdana", value: "Verdana, sans-serif", category: "Sans" },
  {
    label: "Trebuchet MS",
    value: "'Trebuchet MS', sans-serif",
    category: "Sans",
  },
  {
    label: "Gill Sans",
    value: "'Gill Sans', 'Gill Sans MT', sans-serif",
    category: "Sans",
  },
  { label: "Oswald", value: "Oswald, sans-serif", category: "Condensed" },
  {
    label: "Bebas Neue",
    value: "'Bebas Neue', sans-serif",
    category: "Display",
  },
  { label: "Anton", value: "Anton, sans-serif", category: "Display" },
  {
    label: "Impact",
    value: "Impact, 'Arial Black', sans-serif",
    category: "Display",
  },
  {
    label: "Playfair Display",
    value: "'Playfair Display', serif",
    category: "Serif",
  },
  {
    label: "Georgia",
    value: "Georgia, 'Times New Roman', serif",
    category: "Serif",
  },
  {
    label: "Palatino",
    value: "'Palatino Linotype', 'Book Antiqua', Palatino, serif",
    category: "Serif",
  },
  { label: "Courier New", value: "'Courier New', monospace", category: "Mono" },
  {
    label: "Lucida Console",
    value: "'Lucida Console', Monaco, monospace",
    category: "Mono",
  },
  { label: "Lobster", value: "Lobster, cursive", category: "Script" },
  { label: "Pacifico", value: "Pacifico, cursive", category: "Script" },
  { label: "Caveat", value: "Caveat, cursive", category: "Script" },
  {
    label: "Brush Script",
    value: "'Brush Script MT', cursive",
    category: "Script",
  },
];

// Map a CSS font-family value back to its catalog label (for display).
function fontLabel(value: string): string {
  const found = FONT_CATALOG.find((f) => f.value === value);
  if (found) return found.label;
  // Try matching by first font name
  const first = value.split(",")[0].replace(/['"]/g, "").trim();
  return first || value;
}

// ===== Color swatches =====
// ===== Color swatches — curated lyric-video palette =====
// Neutrals (3) · warm (4) · cool (4) · vivid accents (4)
// Chosen for strong contrast on both dark and light backgrounds.
const COLOR_SWATCHES = [
  "#ffffff", "#d4d4d8", "#0a0a0a",
  "#fbbf24", "#f97316", "#ef4444", "#be123c",
  "#06b6d4", "#3b82f6", "#8b5cf6", "#1e1b4b",
  "#ec4899", "#10b981", "#22d3ee",
];

// ===== Sample text for previews =====
const SAMPLE_TEXT = "Every heartbeat is a song";

// SSR-safe mount gate (matches page.tsx useMounted).
function useMounted() {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
}

// Shared offscreen canvas for text measurement (not component state).
let measureCanvas: HTMLCanvasElement | null = null;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!measureCanvas) measureCanvas = document.createElement("canvas");
  return measureCanvas.getContext("2d");
}

// ===== PresetPreview: CSS-based renderer matching canvas draft-render output =====
interface PreviewOpts {
  preset: Preset;
  params: Record<string, number | string>;
  scale?: number;
  sampleText?: string;
  width?: number;
  height?: number;
  backgroundImage?: string; // CSS background value
  animate?: boolean;
  autoFit?: boolean;
  padding?: number; // percent
  position?: { x: number; y: number }; // user-customized position (defaults to preset.position)
}

export function PresetPreview({
  preset,
  params,
  scale = 1,
  sampleText = SAMPLE_TEXT,
  width = 300,
  height = 170,
  backgroundImage,
  animate = true,
  autoFit = false,
  padding = 8,
  position,
}: PreviewOpts) {
  const color = String(params.color ?? "#ffffff");
  const shadow = String(params.shadow ?? params.glow ?? "#000000");
  const glow = String(params.glow ?? params.shadow ?? "#ff00d4");
  const font = String(params.font ?? "Inter, system-ui, sans-serif");
  const fontSizeVmin = Number(params.fontSize ?? 6) * scale;
  const baseFontSize = Math.max(
    8,
    Math.round((Math.min(width, height) * fontSizeVmin) / 100),
  );
  // Auto-fit: shrink font so text fits within (width - 2×padding%).
  // Uses canvas measureText for accuracy, falls back to CSS if unavailable.
  const fontSize = useMemo(() => {
    if (!autoFit) return baseFontSize;
    const paddingPx = (padding / 100) * width;
    const maxWidth = width - 2 * paddingPx;
    const minSize = 8; // preview floor (smaller than render floor of 20px)
    try {
      const ctx = getMeasureCtx();
      if (!ctx) return baseFontSize;
      ctx.font = `bold ${baseFontSize}px ${font}`;
      if (ctx.measureText(sampleText).width <= maxWidth) return baseFontSize;
      let lo = minSize,
        hi = baseFontSize;
      while (hi - lo > 1) {
        const mid = Math.round((lo + hi) / 2);
        ctx.font = `bold ${mid}px ${font}`;
        if (ctx.measureText(sampleText).width <= maxWidth) lo = mid;
        else hi = mid;
      }
      return lo;
    } catch {
      return baseFontSize;
    }
  }, [autoFit, padding, width, baseFontSize, font, sampleText]);
  const pos = position ?? preset.position;
  const x = `${pos.x * 100}%`;
  const y = `${pos.y * 100}%`;

  const bgStyle: React.CSSProperties = {
    width,
    height,
    position: "relative",
    overflow: "hidden",
    borderRadius: 8,
    background: backgroundImage
      ? backgroundImage
      : "linear-gradient(135deg, #0f0c29 0%, #302b63 50%, #24243e 100%)",
  };

  const paddingPx = (padding / 100) * width;
  const baseTextStyle: React.CSSProperties = {
    position: "absolute",
    left: x,
    top: y,
    transform: "translate(-50%, -50%)",
    fontFamily: font,
    fontSize,
    color,
    whiteSpace: autoFit ? "nowrap" : "normal",
    textAlign: "center",
    lineHeight: 1.3,
    margin: 0,
    maxWidth: autoFit ? "100%" : `${width - 2 * paddingPx}px`,
    overflow: "hidden",
    textOverflow: autoFit ? "ellipsis" : "clip",
    wordBreak: "break-word",
  };

  // Per-preset rendering — mirrors draft-render.ts canvas logic
  let textElement: React.ReactNode = null;

  switch (preset.id) {
    case "karaoke-bounce": {
      const words = sampleText.split(" ");
      const gap = fontSize * 0.3;
      textElement = (
        <div
          style={{
            ...baseTextStyle,
            display: "flex",
            flexWrap: "nowrap",
            whiteSpace: "nowrap",
            wordBreak: "keep-all",
            maxWidth: "100%",
            gap,
            textShadow: `0 2px 6px ${shadow}`,
            fontWeight: 700,
          }}
        >
          {words.map((w, i) => (
            <span
              key={i}
              style={{
                display: "inline-block",
                animationName: animate ? "karaoke-bounce-anim" : undefined,
                animationDuration: animate ? "2.4s" : undefined,
                animationTimingFunction: animate ? "ease-in-out" : undefined,
                animationIterationCount: animate ? "infinite" : undefined,
                animationDelay: `${i * 0.18}s`,
              }}
            >
              {w}
            </span>
          ))}
        </div>
      );
      break;
    }
    case "neon-glow": {
      textElement = (
        <div
          style={{
            ...baseTextStyle,
            fontWeight: 700,
            textShadow: `0 0 8px ${glow}, 0 0 16px ${glow}, 0 0 24px ${glow}`,
            animation: animate
              ? "neon-glow-anim 2s ease-in-out infinite"
              : undefined,
          }}
        >
          {sampleText}
        </div>
      );
      break;
    }
    case "typewriter": {
      // Static representation: show ~60% of text + cursor
      const shown = sampleText.slice(0, Math.ceil(sampleText.length * 0.6));
      textElement = (
        <div
          style={{
            ...baseTextStyle,
            fontWeight: 600,
          }}
        >
          {shown}
          <span
            style={{
              display: "inline-block",
              width: "0.6ch",
              animation: animate
                ? "blink-cursor 0.8s step-end infinite"
                : undefined,
            }}
          >
            |
          </span>
        </div>
      );
      break;
    }
    case "slide-up": {
      const accent = String(params.accent ?? "#ff3b6b");
      textElement = (
        <div style={{ ...baseTextStyle, textAlign: "center" }}>
          <div
            style={{
              textShadow: `0 2px 6px ${shadow}`,
              fontWeight: 600,
              animation: animate
                ? "slide-up-anim 3s ease-in-out infinite"
                : undefined,
            }}
          >
            {sampleText}
          </div>
          <div
            style={{
              marginTop: 6,
              height: 3,
              width: fontSize * 3,
              marginLeft: "auto",
              marginRight: "auto",
              background: accent,
              borderRadius: 2,
            }}
          />
        </div>
      );
      break;
    }
    case "drop-shadow-pop": {
      textElement = (
        <div
          style={{
            ...baseTextStyle,
            fontWeight: 900,
            textShadow: `4px 4px 0 ${shadow}`,
            letterSpacing: "0.02em",
            animation: animate
              ? "drop-shadow-pop-anim 3s ease-in-out infinite"
              : undefined,
          }}
        >
          {sampleText}
        </div>
      );
      break;
    }
    case "cinematic-letterbox": {
      const barColor = String(params.bar ?? "#000000");
      const bg = barColor === "transparent" ? "transparent" : `${barColor}99`;
      textElement = (
        <div
          style={{
            ...baseTextStyle,
            fontWeight: 500,
            textShadow: `0 1px 4px rgba(0,0,0,0.8)`,
            background: bg,
            padding:
              bg === "transparent"
                ? 0
                : `${fontSize * 0.2}px ${fontSize * 0.5}px`,
            borderRadius: 4,
          }}
        >
          {sampleText}
        </div>
      );
      break;
    }
    case "fade-center":
    default: {
      textElement = (
        <div
          style={{
            ...baseTextStyle,
            fontWeight: 400,
            textShadow: `0 2px 8px ${shadow}`,
            animation: animate
              ? "fade-center-anim 3s ease-in-out infinite"
              : undefined,
          }}
        >
          {sampleText}
        </div>
      );
      break;
    }
  }

  return (
    <div style={bgStyle}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          zIndex: 2,
          overflow: "hidden",
        }}
      >
        {textElement}
      </div>
    </div>
  );
}

// ===== FontSelect: custom dropdown rendering each option in its own font =====
function FontSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const ref = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node))
        setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const filtered = FONT_CATALOG.filter((f) =>
    f.label.toLowerCase().includes(filter.toLowerCase()),
  );
  const grouped = filtered.reduce<Record<string, FontEntry[]>>((acc, f) => {
    (acc[f.category] ??= []).push(f);
    return acc;
  }, {});
  const categoryOrder: FontEntry["category"][] = [
    "Sans",
    "Condensed",
    "Display",
    "Serif",
    "Mono",
    "Script",
  ];

  // Scroll active option into view when navigating with keyboard.
  useEffect(() => {
    if (!open || !listRef.current) return;
    const el = listRef.current.querySelectorAll<HTMLElement>(
      ".font-select-option",
    )[activeIdx];
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.min(i + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const f = filtered[activeIdx];
      if (f) {
        onChange(f.value);
        setOpen(false);
        setFilter("");
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      setFilter("");
    }
  };

  return (
    <div className="font-select" ref={ref} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="font-select-trigger"
        onClick={() => {
          setOpen((o) => !o);
          setActiveIdx(0);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span style={{ fontFamily: value, fontSize: 15 }}>
          {fontLabel(value)}
        </span>
        <span className="font-select-arrow">{open ? "▲" : "▼"}</span>
      </button>
      {open && (
        <div className="font-select-panel" role="listbox">
          <input
            type="text"
            className="font-select-filter"
            placeholder="Search fonts..."
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setActiveIdx(0);
            }}
            autoFocus
            aria-label="Search fonts"
          />
          <div className="font-select-list" ref={listRef}>
            {categoryOrder.map((cat) =>
              grouped[cat]?.length ? (
                <div key={cat}>
                  <div className="font-select-category">{cat}</div>
                  {grouped[cat].map((f) => {
                    const idx = filtered.indexOf(f);
                    return (
                      <button
                        key={f.value}
                        type="button"
                        className={`font-select-option ${value === f.value ? "selected" : ""} ${idx === activeIdx ? "active" : ""}`}
                        style={{ fontFamily: f.value }}
                        onClick={() => {
                          onChange(f.value);
                          setOpen(false);
                          setFilter("");
                        }}
                        onMouseEnter={() => setActiveIdx(idx)}
                        role="option"
                        aria-selected={value === f.value}
                      >
                        {f.label}
                        <span className="font-select-sample">Aa Bb 123</span>
                      </button>
                    );
                  })}
                </div>
              ) : null,
            )}
            {!filtered.length && (
              <div className="font-select-empty">
                No fonts match &quot;{filter}&quot;
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ===== ColorInput: swatches + native picker =====
export function ColorInput({
  value,
  onChange,
  label: _label,
}: {
  value: string;
  onChange: (v: string) => void;
  label?: string;
}) {
  const isTransparent = value === "transparent";
  // Native color input can't represent transparent — use black as the picker fallback.
  const pickerValue = isTransparent ? "#000000" : value;
  return (
    <div className="color-input">
      <div className="color-swatches">
        <button
          type="button"
          className={`color-swatch color-swatch-transparent ${isTransparent ? "active" : ""}`}
          onClick={() => onChange("transparent")}
          title="Transparent"
        />
        {COLOR_SWATCHES.map((c) => (
          <button
            key={c}
            type="button"
            className={`color-swatch ${value.toLowerCase() === c.toLowerCase() ? "active" : ""}`}
            style={{ background: c }}
            onClick={() => onChange(c)}
            title={c}
          />
        ))}
      </div>
      <div className="color-custom">
        <input
          type="color"
          value={pickerValue}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="color-hex">
          {isTransparent ? "NONE" : value.toUpperCase()}
        </span>
      </div>
    </div>
  );
}

// ===== PresetCard: visual card with live mini preview =====
// Animates the preview while hovered so the user sees the actual effect.
function PresetCard({
  preset,
  selected,
  onClick,
}: {
  preset: Preset;
  selected: boolean;
  onClick: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const params: Record<string, number | string> = {};
  preset.params.forEach((p) => (params[p.key] = p.default));
  return (
    <div
      className={`preset-card-v2 ${selected ? "active" : ""}`}
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <PresetPreview
        preset={preset}
        params={params}
        width={136}
        height={77}
        animate={hovered || selected}
      />
      <div className="preset-card-info">
        <div className="preset-card-name">{preset.name}</div>
      </div>
      {selected && <div className="preset-card-check">✓</div>}
    </div>
  );
}

// ===== ParamRow: single parameter editor =====
function ParamRow({
  spec,
  value,
  onChange,
}: {
  spec: PresetParamSpec;
  value: number | string;
  onChange: (v: number | string) => void;
}) {
  return (
    <div className="param-row">
      <label>{spec.label}</label>
      {spec.type === "color" && (
        <ColorInput value={String(value)} onChange={onChange} />
      )}
      {spec.type === "range" && (
        <div className="range-row">
          <input
            type="range"
            min={spec.min}
            max={spec.max}
            step={spec.step}
            value={Number(value)}
            onChange={(e) => onChange(Number(e.target.value))}
          />
          <span className="range-value">
            {Number(value).toFixed(spec.step && spec.step < 1 ? 2 : 0)}
          </span>
        </div>
      )}
      {spec.type === "font" && (
        <FontSelect value={String(value)} onChange={onChange} />
      )}
      {spec.type === "select" && (
        <select
          value={String(value)}
          onChange={(e) => onChange(e.target.value)}
        >
          {spec.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

// ===== PresetSection: full redesigned presets UI =====
export function PresetSection({
  cfg,
  onChange,
  backgroundImageUrl,
  aspect,
}: {
  cfg: PresetConfig;
  onChange: (c: PresetConfig) => void;
  backgroundImageUrl?: string;
  aspect?: AspectInfo | null;
}) {
  const preset = getPreset(cfg.presetId);
  const bgImage = backgroundImageUrl
    ? `url(${backgroundImageUrl}) center/cover`
    : undefined;

  // Dynamic max font size: the largest vmin where a single capital "W"
  // fills the available width (canvasWidth - 2×padding). Beyond this, even
  // one character overflows. Smart fit handles fitting actual lyric lines.
  const fsSpec = preset.params.find((p) => p.key === "fontSize");
  const presetMax = fsSpec?.max ?? 14;
  const mounted = useMounted();
  const dynamicMax = useMemo(() => {
    const target = aspect
      ? ASPECT_PRESETS[aspect.ratio]
      : ASPECT_PRESETS["16:9"];
    const cw = target.width;
    const minDim = Math.min(cw, target.height);
    const paddingPx = (cfg.padding / 100) * cw;
    const maxWidth = cw - 2 * paddingPx;
    const font = String(cfg.params.font ?? "Inter, system-ui, sans-serif");
    try {
      const ctx = getMeasureCtx();
      if (!ctx) return presetMax;
      // Binary search: find max vmin where a single "W" fits in maxWidth
      let lo = 1,
        hi = 100;
      while (hi - lo > 0.5) {
        const mid = (lo + hi) / 2;
        const px = Math.round((minDim * mid) / 100);
        ctx.font = `bold ${px}px ${font}`;
        if (ctx.measureText("W").width <= maxWidth) lo = mid;
        else hi = mid;
      }
      return Math.max(presetMax, Math.min(100, Math.round(lo * 2) / 2));
    } catch {
      return presetMax;
    }
  }, [aspect, cfg.padding, cfg.params.font, presetMax]);

  return (
    <div className="preset-section preset-split">
      {/* Left column (30%): all 7 template cards */}
      <div className="preset-templates-col">
        <label>Templates</label>
        <div className="preset-grid-v2 preset-grid-stack">
          {PRESETS.map((p) => (
            <PresetCard
              key={p.id}
              preset={p}
              selected={cfg.presetId === p.id}
              onClick={() => onChange(defaultPresetConfig(p.id))}
            />
          ))}
        </div>
      </div>

      {/* Right column (70%): live preview + controls + params */}
      <div className="preset-tools-col">
        <div className="preset-live-preview">
          <label>Live preview</label>
          <PresetPreview
            preset={preset}
            params={cfg.params}
            scale={cfg.scale}
            width={400}
            height={225}
            backgroundImage={bgImage}
            animate
            autoFit={cfg.autoFit}
            padding={cfg.padding}
            position={cfg.position}
          />
        </div>

        {/* Sliders (40/40) + Smart fit & Reset (20) */}
        <div className="preset-controls-grid">
          {(() => {
            if (!fsSpec) return null;
            const maxFs = mounted ? dynamicMax : presetMax;
            const fsVal = Math.min(
              Number(cfg.params.fontSize ?? fsSpec.default),
              maxFs,
            );
            return (
              <div className="param-row">
                <label>{cfg.autoFit ? "Max font size" : fsSpec.label}</label>
                <div className="range-row">
                  <input
                    type="range"
                    min={fsSpec.min}
                    max={maxFs}
                    step={fsSpec.step}
                    value={fsVal}
                    onChange={(e) =>
                      onChange({
                        ...cfg,
                        params: {
                          ...cfg.params,
                          fontSize: Number(e.target.value),
                        },
                      })
                    }
                  />
                  <span className="range-value">
                    {fsVal.toFixed(fsSpec.step && fsSpec.step < 1 ? 2 : 0)}
                  </span>
                </div>
              </div>
            );
          })()}
          <div className="param-row">
            <label>Side padding</label>
            <div className="range-row">
              <input
                type="range"
                min={0}
                max={25}
                step={1}
                value={cfg.padding}
                onChange={(e) =>
                  onChange({ ...cfg, padding: Number(e.target.value) })
                }
              />
              <span className="range-value">{cfg.padding}%</span>
            </div>
          </div>
          <div className="preset-actions-col">
            <label
              className="autofit-toggle"
              title="Shrinks long lines and expands short lines to fit within padding"
            >
              <input
                type="checkbox"
                checked={cfg.autoFit}
                onChange={(e) =>
                  onChange({ ...cfg, autoFit: e.target.checked })
                }
              />
              <span>Smart fit</span>
            </label>
          </div>
        </div>

        {/* Position X + Position Y + Reset */}
        <div className="preset-pos-row">
          <div className="param-row">
            <label>Position X</label>
            <div className="range-row">
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={cfg.position.x}
                onChange={(e) =>
                  onChange({
                    ...cfg,
                    position: { ...cfg.position, x: Number(e.target.value) },
                  })
                }
              />
              <span className="range-value">
                {(cfg.position.x * 100).toFixed(0)}%
              </span>
            </div>
          </div>
          <div className="param-row">
            <label>Position Y</label>
            <div className="range-row">
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={cfg.position.y}
                onChange={(e) =>
                  onChange({
                    ...cfg,
                    position: { ...cfg.position, y: Number(e.target.value) },
                  })
                }
              />
              <span className="range-value">
                {(cfg.position.y * 100).toFixed(0)}%
              </span>
            </div>
          </div>
          <button
            className="preset-reset-btn"
            onClick={() => {
              const def = defaultPresetConfig(cfg.presetId);
              onChange({
                ...def,
                presetId: cfg.presetId,
                params: {
                  ...def.params,
                  ...cfg.params,
                  fontSize: def.params.fontSize,
                },
                position: def.position,
                padding: def.padding,
                autoFit: def.autoFit,
                scale: def.scale,
              });
            }}
            title="Reset font size, padding, position & smart fit to defaults"
          >
            ↺ Reset
          </button>
        </div>

        <div className="preset-params">
          {preset.params
            .filter((p) => p.type !== "color" && p.key !== "fontSize")
            .map((p) => (
              <ParamRow
                key={p.key}
                spec={p}
                value={cfg.params[p.key] ?? p.default}
                onChange={(v) =>
                  onChange({ ...cfg, params: { ...cfg.params, [p.key]: v } })
                }
              />
            ))}
        </div>
      </div>
    </div>
  );
}
