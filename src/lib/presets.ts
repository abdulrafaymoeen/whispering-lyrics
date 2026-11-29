import type { AspectInfo, AspectRatio, Preset, PresetId } from "@/types";

// Common output resolutions per aspect ratio.
// Publish mode picks the highest that fits the source image dimensions
// (capped at source). Draft mode always downscales to ~1/4.
export const ASPECT_PRESETS: Record<AspectRatio, AspectInfo> = {
  "16:9": { ratio: "16:9", width: 1920, height: 1080, label: "Landscape 16:9" },
  "9:16": { ratio: "9:16", width: 1080, height: 1920, label: "Vertical 9:16 (Reels/Shorts/Status)" },
  "1:1":  { ratio: "1:1",  width: 1080, height: 1080, label: "Square 1:1 (Instagram)" },
  "4:5":  { ratio: "4:5",  width: 1080, height: 1350, label: "Portrait 4:5 (Instagram Feed)" },
  "21:9": { ratio: "21:9", width: 2560, height: 1080, label: "Ultrawide 21:9 (Cinematic)" },
};

// Map raw image w/h to closest supported aspect ratio.
export function inferAspect(w: number, h: number): AspectInfo {
  const ratio = w / h;
  let best: AspectRatio = "16:9";
  let bestDiff = Infinity;
  (Object.keys(ASPECT_PRESETS) as AspectRatio[]).forEach((r) => {
    const target = ASPECT_PRESETS[r].width / ASPECT_PRESETS[r].height;
    const diff = Math.abs(ratio - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = r;
    }
  });
  return ASPECT_PRESETS[best];
}

// Pick actual render dimensions for a mode.
// Publish: cap to source image dims (never upscale beyond source),
//          keep target aspect by cropping/padding logic in ffmpeg.
// Draft:   quarter resolution, 30fps, low bitrate.
export function resolveDimensions(
  aspect: AspectInfo,
  mode: "draft" | "publish",
  sourceW: number,
  sourceH: number
): { width: number; height: number } {
  const target = ASPECT_PRESETS[aspect.ratio];
  if (mode === "draft") {
    const scale = 0.25;
    return {
      width: Math.round(target.width * scale),
      height: Math.round(target.height * scale),
    };
  }
  // Publish: use target dims but cap to source if source smaller in both axes
  const capW = Math.min(target.width, Math.max(sourceW, 640));
  const capH = Math.min(target.height, Math.max(sourceH, 360));
  // Keep exact aspect ratio of target (snap back to target if cap distorts)
  const targetRatio = target.width / target.height;
  let w = capW;
  let h = Math.round(w / targetRatio);
  if (h > capH) {
    h = capH;
    w = Math.round(h * targetRatio);
  }
  // Even numbers required by many encoders
  if (w % 2) w -= 1;
  if (h % 2) h -= 1;
  return { width: w, height: h };
}

export const PRESETS: Preset[] = [
  {
    id: "karaoke-bounce",
    name: "Karaoke Bounce",
    description: "Word-by-word bounce, bold white text, dark shadow.",
    className: "preset-karaoke-bounce",
    animation: "karaoke-bounce-anim",
    position: { x: 0.5, y: 0.8 },
    boxed: false,
    params: [
      { key: "color", label: "Text color", type: "color", default: "#ffffff" },
      { key: "shadow", label: "Shadow color", type: "color", default: "#000000" },
      { key: "fontSize", label: "Font size (vmin)", type: "range", min: 4, max: 14, step: 0.5, default: 7 },
      { key: "font", label: "Font family", type: "font", default: "Inter, system-ui, sans-serif" },
    ],
  },
  {
    id: "fade-center",
    name: "Fade Center",
    description: "Soft fade-in/out, centered, elegant serif.",
    className: "preset-fade-center",
    animation: "fade-center-anim",
    position: { x: 0.5, y: 0.5 },
    boxed: false,
    params: [
      { key: "color", label: "Text color", type: "color", default: "#f5f5f5" },
      { key: "fontSize", label: "Font size (vmin)", type: "range", min: 4, max: 14, step: 0.5, default: 6 },
      { key: "font", label: "Font family", type: "font", default: "Georgia, 'Times New Roman', serif" },
    ],
  },
  {
    id: "slide-up",
    name: "Slide Up",
    description: "Line slides up from bottom, holds, fades.",
    className: "preset-slide-up",
    animation: "slide-up-anim",
    position: { x: 0.5, y: 0.75 },
    boxed: false,
    params: [
      { key: "color", label: "Text color", type: "color", default: "#ffffff" },
      { key: "accent", label: "Accent bar color", type: "color", default: "#ff3b6b" },
      { key: "fontSize", label: "Font size (vmin)", type: "range", min: 4, max: 14, step: 0.5, default: 6.5 },
      { key: "font", label: "Font family", type: "font", default: "Inter, system-ui, sans-serif" },
    ],
  },
  {
    id: "neon-glow",
    name: "Neon Glow",
    description: "Pulsing neon glow, dark background blend.",
    className: "preset-neon-glow",
    animation: "neon-glow-anim",
    position: { x: 0.5, y: 0.5 },
    boxed: false,
    params: [
      { key: "color", label: "Text color", type: "color", default: "#00eaff" },
      { key: "glow", label: "Glow color", type: "color", default: "#ff00d4" },
      { key: "fontSize", label: "Font size (vmin)", type: "range", min: 4, max: 14, step: 0.5, default: 7 },
      { key: "font", label: "Font family", type: "font", default: "'Courier New', monospace" },
    ],
  },
  {
    id: "cinematic-letterbox",
    name: "Cinematic Letterbox",
    description: "Letterbox bars, bottom-center caption, subtle zoom.",
    className: "preset-cinematic-letterbox",
    animation: "cinematic-zoom-anim",
    position: { x: 0.5, y: 0.82 },
    boxed: true,
    params: [
      { key: "color", label: "Text color", type: "color", default: "#ffffff" },
      { key: "bar", label: "Text bg color", type: "color", default: "#000000" },
      { key: "fontSize", label: "Font size (vmin)", type: "range", min: 4, max: 12, step: 0.5, default: 5.5 },
      { key: "font", label: "Font family", type: "font", default: "Inter, system-ui, sans-serif" },
    ],
  },
  {
    id: "typewriter",
    name: "Typewriter",
    description: "Characters appear one-by-one, cursor blink.",
    className: "preset-typewriter",
    animation: "typewriter-anim",
    position: { x: 0.5, y: 0.5 },
    boxed: false,
    params: [
      { key: "color", label: "Text color", type: "color", default: "#00ff66" },
      { key: "cursor", label: "Cursor color", type: "color", default: "#00ff66" },
      { key: "fontSize", label: "Font size (vmin)", type: "range", min: 4, max: 12, step: 0.5, default: 6 },
      { key: "font", label: "Font family", type: "font", default: "'Courier New', monospace" },
    ],
  },
  {
    id: "drop-shadow-pop",
    name: "Drop Shadow Pop",
    description: "Bold pop-in with hard offset shadow, hip-hop style.",
    className: "preset-drop-shadow-pop",
    animation: "drop-shadow-pop-anim",
    position: { x: 0.5, y: 0.5 },
    boxed: false,
    params: [
      { key: "color", label: "Text color", type: "color", default: "#ffd400" },
      { key: "shadow", label: "Shadow color", type: "color", default: "#c2002d" },
      { key: "fontSize", label: "Font size (vmin)", type: "range", min: 5, max: 16, step: 0.5, default: 5.5 },
      { key: "font", label: "Font family", type: "font", default: "Impact, 'Arial Black', sans-serif" },
    ],
  },
];

export function getPreset(id: string): Preset {
  return PRESETS.find((p) => p.id === id) ?? PRESETS[0];
}

export function defaultPresetConfig(presetId: PresetId) {
  const preset = getPreset(presetId);
  const params: Record<string, number | string> = {};
  preset.params.forEach((p) => (params[p.key] = p.default));
  return {
    presetId,
    params,
    position: preset.position,
    scale: 1,
    padding: 8, // 8% horizontal padding by default
    autoFit: false,
  };
}
