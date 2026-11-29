// Shared render core — pure drawing logic used by BOTH:
//   - browser preview (draft-render.ts, via HTMLCanvasElement)
//   - server-side export (server-render.ts, via @napi-rs/canvas)
//
// drawAt(ctx, t) is a pure function of time. Same code path → WYSIWYG.
// Do NOT add browser-only or node-only APIs here. The ctx/image types are
// intentionally structural (duck-typed) so both CanvasRenderingContext2D
// and @napi-rs/canvas SKContext satisfy them.

import type { AlignmentResult, PresetConfig } from "@/types";
import { getPreset } from "./presets";

// Minimal ctx surface that drawAt needs. Both browser CanvasRenderingContext2D
// and @napi-rs/canvas SKContext implement this subset.
export interface RenderCtx {
  canvas: { width: number; height: number };
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  fillStyle: string;
  globalAlpha: number;
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(img: RenderImage, dx: number, dy: number, dw: number, dh: number): void;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number };
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
}

export interface RenderImage {
  width: number;
  height: number;
}

export interface RenderCoreOpts {
  ctx: RenderCtx;
  image: RenderImage;
  alignment: AlignmentResult;
  preset: PresetConfig;
  // Optional title shown before the first lyric line. Displayed from t=0
  // until min(titleDuration, firstLine.start). Defaults to 10 seconds.
  title?: string;
  titleDuration?: number;
}

export interface RenderCore {
  drawAt: (t: number) => void;
  updatePreset: (preset: PresetConfig) => void;
}

export function createRenderCore(opts: RenderCoreOpts): RenderCore {
  const { ctx, image, alignment } = opts;
  // Mutable preset — updated live via updatePreset() without rebuilding.
  let preset = opts.preset;
  let presetDef = getPreset(preset.presetId);

  // Smart fit: shrink font so text fits on one line within padding.
  // Safe limits: never below 20px (unreadable) or above the base size.
  function fitFontSize(
    text: string,
    baseFontSize: number,
    fontStr: string,
    cw: number,
  ): number {
    if (!text) return baseFontSize;
    const paddingPx = (preset.padding / 100) * cw;
    const maxWidth = cw - 2 * paddingPx;
    const minSize = 20;
    ctx.font = `bold ${baseFontSize}px ${fontStr}`;
    if (ctx.measureText(text).width <= maxWidth) return baseFontSize;
    let lo = minSize, hi = baseFontSize;
    while (hi - lo > 1) {
      const mid = Math.round((lo + hi) / 2);
      ctx.font = `bold ${mid}px ${fontStr}`;
      if (ctx.measureText(text).width <= maxWidth) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  // Wrap text into lines that fit within maxWidth. Used when smart fit is OFF.
  function wrapText(text: string, maxWidth: number, fontStr: string): string[] {
    ctx.font = fontStr;
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length <= 1) return [text];
    const lines: string[] = [];
    let current = "";
    for (const word of words) {
      const test = current ? current + " " + word : word;
      if (ctx.measureText(test).width <= maxWidth) {
        current = test;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
    return lines.length ? lines : [text];
  }

  // Draw multiple lines centered vertically at (x, y).
  function drawLinesCentered(lines: string[], x: number, y: number, fs: number, lh: number) {
    const totalH = (lines.length - 1) * fs * lh;
    const startY = y - totalH / 2;
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], x, startY + i * fs * lh);
    }
  }

  // Compute the final font size and wrapped lines for a given text.
  // - Smart fit ON: shrink font to fit one line, no wrapping.
  // - Smart fit OFF: keep font size, wrap at padding boundary.
  function layoutText(text: string, baseFontSize: number, font: string, cw: number) {
    const paddingPx = (preset.padding / 100) * cw;
    const maxWidth = Math.max(50, cw - 2 * paddingPx);
    const fontStr = `bold ${baseFontSize}px ${font}`;
    if (preset.autoFit) {
      const fs = fitFontSize(text, baseFontSize, font, cw);
      return { fontSize: fs, lines: [text] as string[] };
    }
    const lines = wrapText(text, maxWidth, fontStr);
    return { fontSize: baseFontSize, lines };
  }

  // Title timing: from 0 to min(titleDuration, firstLine.start).
  // If firstLine.start is 0, title is skipped (no room before it).
  const titleDuration = opts.titleDuration ?? 10;
  const firstLineStart = alignment.lines.length ? alignment.lines[0].start : 0;
  const titleEnd = Math.min(titleDuration, firstLineStart);
  const showTitle = !!opts.title && titleEnd > 0;

  function drawAt(t: number) {
    // Background cover-fit
    const cw = ctx.canvas.width, ch = ctx.canvas.height;
    const ir = image.width / image.height;
    const cr = cw / ch;
    let dw = cw, dh = ch, dx = 0, dy = 0;
    if (ir > cr) {
      dh = ch; dw = ch * ir; dx = (cw - dw) / 2;
    } else {
      dw = cw; dh = cw / ir; dy = (ch - dh) / 2;
    }
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(image, dx, dy, dw, dh);

    // Title card: shown from t=0 until min(titleDuration, firstLine.start).
    // Rendered larger than lyric lines, centered, with a fade in/out.
    if (showTitle && t < titleEnd) {
      const titleText = opts.title!;
      const titleFontVmin = Number(preset.params.fontSize ?? 6) * (preset.scale ?? 1) * 1.4;
      const titleFontSizeBase = Math.round((Math.min(cw, ch) * titleFontVmin) / 100);
      const titleFont = String(preset.params.font ?? "Inter");
      const { fontSize: titleFontSize, lines: titleLines } = layoutText(titleText, titleFontSizeBase, titleFont, cw);
      ctx.font = `bold ${titleFontSize}px ${titleFont}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      const tx = cw / 2;
      const ty = ch / 2;
      const color = String(preset.params.color ?? "#fff");
      const shadow = String(preset.params.shadow ?? preset.params.glow ?? "#000");

      // Fade in (0.5s) + fade out (last 0.5s of title window).
      const fadeDur = 0.5;
      const fadeOutStart = titleEnd - fadeDur;
      let titleAlpha = 1;
      if (t < fadeDur) titleAlpha = t / fadeDur;
      else if (t > fadeOutStart) titleAlpha = Math.max(0, (titleEnd - t) / fadeDur);

      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, titleAlpha));
      ctx.shadowColor = shadow;
      ctx.shadowBlur = 12;
      ctx.fillStyle = color;
      drawLinesCentered(titleLines, tx, ty, titleFontSize, 1.3);
      ctx.restore();
      return;
    }

    // Active line
    const line = alignment.lines.find((l) => t >= l.start && t < l.end);
    if (!line) return;

    const text = line.text;
    const fontSizeVmin = Number(preset.params.fontSize ?? 6) * (preset.scale ?? 1);
    const fontSizeBase = Math.round((Math.min(cw, ch) * fontSizeVmin) / 100);
    const font = String(preset.params.font ?? "Inter");
    const { fontSize, lines } = layoutText(text, fontSizeBase, font, cw);
    ctx.font = `bold ${fontSize}px ${font}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const x = preset.position.x * cw;
    const y = preset.position.y * ch;
    const lineHeight = 1.3;

    // Per-preset styling
    const color = String(preset.params.color ?? "#fff");
    const shadow = String(preset.params.shadow ?? preset.params.glow ?? "#000");

    const lineDur = line.end - line.start;
    const localT = t - line.start;
    const fade = Math.min(1, localT / 0.3, (lineDur - localT) / 0.3);
    const alpha = Math.max(0, Math.min(1, fade));

    ctx.save();
    ctx.globalAlpha = alpha;

    switch (presetDef.id) {
      case "karaoke-bounce": {
        // Word-by-word bounce: wrap words into rows, animate each word.
        const words = text.split(" ");
        const wordDur = lineDur / words.length;
        const paddingPx = (preset.padding / 100) * cw;
        const maxWidth = Math.max(50, cw - 2 * paddingPx);
        // Group words into rows based on maxWidth
        const rows: string[][] = [];
        let currentRow: string[] = [];
        let rowWidth = 0;
        for (const w of words) {
          const ww = ctx.measureText(w).width + fontSize * 0.3;
          if (rowWidth + ww > maxWidth && currentRow.length) {
            rows.push(currentRow);
            currentRow = [];
            rowWidth = 0;
          }
          currentRow.push(w);
          rowWidth += ww;
        }
        if (currentRow.length) rows.push(currentRow);
        const rowH = fontSize * lineHeight;
        const totalH = (rows.length - 1) * rowH;
        const startY = y - totalH / 2;
        let wordIdx = 0;
        rows.forEach((row, ri) => {
          const totalRowW = row.reduce((s, w) => s + ctx.measureText(w).width + fontSize * 0.3, 0);
          let cx = x - totalRowW / 2;
          const ry = startY + ri * rowH;
          row.forEach((w) => {
            const i = wordIdx++;
            const wt = Math.max(0, Math.min(1, (localT - i * wordDur) / wordDur));
            const scale = 1 + 0.15 * Math.sin(wt * Math.PI);
            ctx.save();
            ctx.translate(cx + ctx.measureText(w).width / 2, ry);
            ctx.scale(scale, scale);
            ctx.shadowColor = shadow;
            ctx.shadowBlur = 4;
            ctx.fillStyle = color;
            ctx.fillText(w, 0, 0);
            ctx.restore();
            cx += ctx.measureText(w).width + fontSize * 0.3;
          });
        });
        break;
      }
      case "neon-glow": {
        ctx.shadowColor = String(preset.params.glow ?? "#ff00d4");
        ctx.shadowBlur = 20 + 10 * Math.sin(t * 6);
        ctx.fillStyle = color;
        drawLinesCentered(lines, x, y, fontSize, lineHeight);
        ctx.shadowBlur = 30;
        drawLinesCentered(lines, x, y, fontSize, lineHeight);
        break;
      }
      case "typewriter": {
        // Show characters progressively; wrap the shown portion.
        const chars = Math.floor((localT / lineDur) * text.length);
        const shown = text.slice(0, chars);
        const paddingPx = (preset.padding / 100) * cw;
        const maxWidth = Math.max(50, cw - 2 * paddingPx);
        const shownLines = preset.autoFit ? [shown] : wrapText(shown, maxWidth, `bold ${fontSize}px ${font}`);
        ctx.fillStyle = color;
        drawLinesCentered(
          shownLines.length ? shownLines : [""],
          x, y, fontSize, lineHeight,
        );
        // Cursor on last line
        if (Math.floor(t * 2) % 2) {
          const lastLine = shownLines[shownLines.length - 1] || "";
          const lastY = y + ((shownLines.length - 1) * fontSize * lineHeight) / 2;
          const cursorX = x + ctx.measureText(lastLine).width / 2 + fontSize * 0.3;
          ctx.fillText("|", cursorX, lastY);
        }
        break;
      }
      case "slide-up": {
        const off = (1 - alpha) * 40;
        ctx.shadowColor = shadow;
        ctx.shadowBlur = 6;
        ctx.fillStyle = color;
        drawLinesCentered(lines, x, y - off, fontSize, lineHeight);
        // accent bar
        ctx.fillStyle = String(preset.params.accent ?? "#ff3b6b");
        ctx.fillRect(x - fontSize * 2, y + fontSize * 0.7, fontSize * 4, 4);
        break;
      }
      case "drop-shadow-pop": {
        const pop = 1 + 0.1 * Math.sin(localT * 8) * Math.exp(-localT);
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(pop, pop);
        ctx.shadowColor = shadow;
        ctx.shadowOffsetX = 6;
        ctx.shadowOffsetY = 6;
        ctx.fillStyle = color;
        drawLinesCentered(lines, 0, 0, fontSize, lineHeight);
        ctx.restore();
        break;
      }
      case "cinematic-letterbox":
      case "fade-center":
      default: {
        ctx.shadowColor = shadow;
        ctx.shadowBlur = 8;
        ctx.fillStyle = color;
        drawLinesCentered(lines, x, y, fontSize, lineHeight);
        break;
      }
    }
    ctx.restore();
  }

  return {
    drawAt,
    updatePreset: (newPreset: PresetConfig) => {
      preset = newPreset;
      presetDef = getPreset(newPreset.presetId);
    },
  };
}
