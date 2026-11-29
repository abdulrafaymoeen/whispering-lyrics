import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import sharp from "sharp";
import { renderVideoServer } from "@/lib/server-render";
import type { RenderRequest } from "@/types";

export const runtime = "nodejs";
export const maxDuration = 1800;

const UPLOADS = path.join(process.cwd(), "uploads");

// Guard against path traversal: resolved path must stay inside UPLOADS.
function safeJoin(base: string, name: string): string | null {
  const full = path.normalize(path.join(base, name));
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

function sseEvent(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function POST(req: NextRequest) {
  const body = (await req.json()) as RenderRequest;
  if (!body.audioName || !body.imageName || !body.alignment) {
    return NextResponse.json({ error: "missing fields" }, { status: 400 });
  }
  // Cap alignment size to prevent OOM (each line = one frame range to draw).
  if (body.alignment.lines.length > 500) {
    return NextResponse.json(
      { error: `too many lyric lines (${body.alignment.lines.length}, max 500)` },
      { status: 400 },
    );
  }
  const audioPath = safeJoin(UPLOADS, body.audioName);
  const imagePath = safeJoin(UPLOADS, body.imageName);
  if (!audioPath || !imagePath) {
    return NextResponse.json({ error: "invalid file name" }, { status: 400 });
  }

  let sourceW: number;
  let sourceH: number;
  try {
    const meta = await sharp(imagePath).metadata();
    if (!meta.width || !meta.height) {
      return NextResponse.json({ error: "could not read image dimensions" }, { status: 400 });
    }
    sourceW = meta.width;
    sourceH = meta.height;
  } catch (e: any) {
    return NextResponse.json({ error: `image read failed: ${e?.message ?? e}` }, { status: 500 });
  }

  // Stream progress via SSE. Client consumes with the same SSE parser as /api/align/stream.
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (name: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(sseEvent(name, data)));
        } catch {
          /* client disconnected */
        }
      };
      try {
        const result = await renderVideoServer({
          audioPath,
          imagePath,
          sourceW,
          sourceH,
          aspect: body.aspect,
          alignment: body.alignment,
          preset: body.preset,
          mode: body.mode,
          title: body.title,
          titleDuration: body.titleDuration,
          onProgress: (_t, pct) => send("progress", { pct }),
        });
        send("result", result);
      } catch (e: any) {
        send("error", { message: e?.message ?? String(e) });
      } finally {
        try { controller.close(); } catch { /* already closed */ }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
