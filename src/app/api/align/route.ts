import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { alignChunked, disposePipeline } from "@/lib/whisper";
import { alignLyrics } from "@/lib/align";
import { ensureDirs } from "@/lib/ffmpeg";

export const runtime = "nodejs";
// Chunked processing means each whisper call is bounded (~60s audio), so the
// overall job can run much longer than a single-call transcription. The
// per-chunk disk cache also means a timeout only loses the active chunk.
export const maxDuration = 3600;

const UPLOADS = path.join(process.cwd(/*turbopackIgnore: true*/), "uploads");

function safeJoin(base: string, name: string): string | null {
  const full = path.normalize(path.join(base, name));
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

export async function POST(req: NextRequest) {
  await ensureDirs();
  const body = await req.json();
  const audioName: string = body.audioName;
  const lyrics: string = body.lyrics ?? "";
  const language: string | undefined = body.language;
  if (!audioName) {
    return NextResponse.json({ error: "audioName required" }, { status: 400 });
  }
  const audioPath = safeJoin(UPLOADS, audioName);
  if (!audioPath) {
    return NextResponse.json({ error: "invalid audio name" }, { status: 400 });
  }
  let audioSize = 0;
  try {
    const st = await fs.stat(audioPath);
    if (!st.isFile()) throw new Error("not a file");
    audioSize = st.size;
  } catch {
    return NextResponse.json({ error: `audio not found: ${audioName}` }, { status: 404 });
  }

  try {
    const { alignment, fromCache } = await alignChunked(
      audioPath,
      audioName,
      audioSize,
      lyrics,
      {
        language,
        wordTimestamps: true,
        chunkSeconds: 60,
        align: alignLyrics,
        cleanupOnSuccess: true,
      }
    );
    return NextResponse.json({ ...alignment, fromCache });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? String(e) }, { status: 500 });
  } finally {
    // Release GPU resources after sync — pipeline reloads on next sync.
    await disposePipeline();
  }
}
