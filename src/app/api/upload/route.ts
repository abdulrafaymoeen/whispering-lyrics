import { NextRequest, NextResponse } from "next/server";
import { File } from "node:buffer";
import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import sharp from "sharp";
import { inferAspect } from "@/lib/presets";
import type { UploadAck, AspectInfo } from "@/types";

export const runtime = "nodejs";

const UPLOADS = path.join(process.cwd(/*turbopackIgnore: true*/), "uploads");
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024; // 200MB

export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "no file" }, { status: 400 });
  }
  // Validate mime type — only audio and image allowed.
  if (!file.type.startsWith("audio/") && !file.type.startsWith("image/")) {
    return NextResponse.json(
      { error: `unsupported file type: ${file.type || "unknown"}` },
      { status: 400 },
    );
  }
  // Reject oversized uploads.
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json(
      { error: `file too large (${(file.size / 1e6).toFixed(1)}MB, max 200MB)` },
      { status: 413 },
    );
  }
  const extension = path.extname(file.name).toLowerCase();
  const safeName = randomUUID() + (/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : "");
  const dest = path.join(UPLOADS, safeName);
  let created = false;
  try {
    await fs.mkdir(UPLOADS, { recursive: true });
    const output = await fs.open(dest, "wx");
    created = true;
    await pipeline(Readable.fromWeb(file.stream() as NodeReadableStream<Uint8Array>), output.createWriteStream());
  } catch {
    if (created) await fs.unlink(dest).catch(() => {});
    return NextResponse.json({ error: "upload failed" }, { status: 500 });
  }

  const ack: UploadAck = {
    name: safeName,
    originalName: file.name,
    url: `/uploads/${safeName}`,
    sizeBytes: file.size,
    mime: file.type || "application/octet-stream",
  };

  // If image, infer aspect
  let aspect: AspectInfo | undefined;
  if (file.type.startsWith("image/")) {
    try {
      const meta = await sharp(dest).metadata();
      aspect = inferAspect(meta.width ?? 0, meta.height ?? 0);
    } catch {
      /* ignore */
    }
  }

  return NextResponse.json({ ...ack, aspect }, { headers: { "Cache-Control": "no-store" } });
}
