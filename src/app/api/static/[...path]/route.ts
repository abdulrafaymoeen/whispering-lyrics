import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";

export const runtime = "nodejs";

const ROOT = process.cwd();
const ALLOWED = new Set(["uploads", "outputs"]);

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".txt": "text/plain",
};

// Route: /api/static/<dir>/<rest...>
// <dir> must be one of ALLOWED. <rest> is the relative file path inside.
// Supports HTTP Range requests so <audio>/<video> elements can seek without
// re-downloading the whole file. Also guards against "Controller already
// closed" errors when the client aborts mid-stream.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const { path: segs } = await params;
  if (!segs || segs.length < 2) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const dir = segs[0];
  if (!ALLOWED.has(dir)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const rest = segs.slice(1).join(path.sep);
  // Block traversal: normalize and verify resolved path stays inside root.
  const root = path.join(await fs.realpath(ROOT), dir);
  const full = path.normalize(path.join(root, rest));
  if (!full.startsWith(root + path.sep)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const resolved = await fs.realpath(full).catch(() => null);
  if (!resolved) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!resolved.startsWith(root + path.sep)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat?.isFile() || stat.size === 0) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const ext = path.extname(full).toLowerCase();
  const mime = MIME[ext] ?? "application/octet-stream";
  const total = stat.size;

  // Parse Range header (bytes=start-end). Browsers send this for media.
  const rangeHeader = req.headers.get("range");
  let start = 0;
  let end = total - 1;
  let isPartial = false;
  if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
    const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      const s = m[1] ? parseInt(m[1], 10) : 0;
      const e = m[2] ? parseInt(m[2], 10) : total - 1;
      if (s <= e && s < total) {
        start = s;
        end = Math.min(e, total - 1);
        isPartial = true;
      }
    }
  }
  const length = end - start + 1;

  // Build a web stream that pumps the file slice and tolerates client aborts.
  // Manually wrapping (instead of Readable.toWeb) lets us swallow enqueue
  // errors thrown after the controller closes on abort.
  const nodeStream = createReadStream(resolved, { start, end });
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
      };
      nodeStream.on("data", (chunk: Buffer | string) => {
        if (closed) return;
        try {
          const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          controller.enqueue(new Uint8Array(bytes));
        } catch {
          // Controller closed by client; stop reading.
          closed = true;
          nodeStream.destroy();
        }
      });
      nodeStream.on("end", close);
      nodeStream.on("error", (err) => {
        // Log but don't crash the process — client may have aborted.
        console.error("[static] stream error:", err.message);
        close();
      });
    },
    cancel() {
      // Client disconnected. Destroy the Node stream to free the FD.
      nodeStream.destroy();
    },
  });

  const status = isPartial ? 206 : 200;
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(length),
    "Accept-Ranges": "bytes",
  };
  if (isPartial) {
    headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
  }
  return new NextResponse(webStream, { status, headers });
}
