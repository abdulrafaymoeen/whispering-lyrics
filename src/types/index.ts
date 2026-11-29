// Shared types for Lyric Video Studio

export type AspectRatio = "16:9" | "9:16" | "1:1" | "4:5" | "21:9";

export interface AspectInfo {
  ratio: AspectRatio;
  width: number;
  height: number;
  label: string;
}

export interface LyricLine {
  id: number;
  text: string;
  start: number; // seconds
  end: number;   // seconds
  // True if this line was inserted from whisper transcription (no matching
  // user lyric). UI may render these differently (e.g. italic / dimmed).
  fromTranscription?: boolean;
}

export interface AlignmentResult {
  lines: LyricLine[];
  duration: number;
  model: string;
}

export type PresetId =
  | "karaoke-bounce"
  | "fade-center"
  | "slide-up"
  | "neon-glow"
  | "cinematic-letterbox"
  | "typewriter"
  | "drop-shadow-pop";

export interface PresetParamSpec {
  key: string;
  label: string;
  type: "color" | "range" | "select" | "font";
  min?: number;
  max?: number;
  step?: number;
  default: number | string;
  options?: { label: string; value: string }[];
}

export interface Preset {
  id: PresetId;
  name: string;
  description: string;
  // CSS class applied to lyric container
  className: string;
  // Keyframe animation name (defined in globals.css)
  animation: string;
  // Tunable params
  params: PresetParamSpec[];
  // Default position on screen
  position: { x: number; y: number }; // 0..1 relative
  // Whether text is boxed/highlighted
  boxed: boolean;
}

export interface PresetConfig {
  presetId: PresetId;
  params: Record<string, number | string>;
  position: { x: number; y: number };
  scale: number; // font scale multiplier
  padding: number; // horizontal padding % (0-25) — text stays within canvas borders
  autoFit: boolean; // auto-shrink font to fit width minus padding
}

export type RenderMode = "draft" | "publish";

export interface RenderRequest {
  audioName: string;
  imageName: string;
  aspect: AspectRatio;
  alignment: AlignmentResult;
  preset: PresetConfig;
  mode: RenderMode;
  duration?: number; // optional trim
  // Optional title shown before the first lyric line. Displayed from t=0
  // until min(titleDuration, firstLine.start). Defaults to 10 seconds.
  title?: string;
  titleDuration?: number;
}

export interface RenderResult {
  outputUrl: string;
  outputName: string;
  width: number;
  height: number;
  duration: number;
  mode: RenderMode;
  sizeBytes: number;
}

export interface SplitRequest {
  inputName: string;
  segmentDuration: number; // seconds per clip
  outputFolder: string;
}

export interface SplitResult {
  folder: string;
  segments: { name: string; url: string; duration: number; sizeBytes: number }[];
  count: number;
}

export interface UploadAck {
  name: string;
  originalName: string;
  url: string;
  sizeBytes: number;
  mime: string;
}
