import { NextRequest } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { alignChunked, disposePipeline } from "@/lib/whisper";
import { alignLyrics } from "@/lib/align";
import { ensureDirs } from "@/lib/ffmpeg";
import { jobIdFor } from "@/lib/align-cache";

export const runtime = "nodejs";
// Long-running stream: keep alive for the whole job. Each chunk emits a
// progress event so the connection never goes idle long enough to time out.
export const maxDuration = 3600;
export const dynamic = "force-dynamic";

const UPLOADS = path.join(process.cwd(/*turbopackIgnore: true*/), "uploads");

function safeJoin(base: string, name: string): string | null {
  const full = path.normalize(path.join(base, name));
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

interface AlignStreamBody {
  audioName: string;
  lyrics: string;
  language?: string;
}

// SSE event encoder. Each event is `event: <name>\ndata: <json>\n\n`.
function sseEvent(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function POST(req: NextRequest) {
  await ensureDirs();
  let body: AlignStreamBody;
  try {
    body = (await req.json()) as AlignStreamBody;
  } catch {
    return new Response(JSON.stringify({ error: "invalid json" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const { audioName, lyrics, language } = body;
  if (!audioName) {
    return new Response(JSON.stringify({ error: "audioName required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const audioPath = safeJoin(UPLOADS, audioName);
  if (!audioPath) {
    return new Response(JSON.stringify({ error: "invalid audio name" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  let audioSize = 0;
  try {
    const st = await fs.stat(audioPath);
    if (!st.isFile()) throw new Error("not a file");
    audioSize = st.size;
  } catch {
    return new Response(JSON.stringify({ error: `audio not found: ${audioName}` }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const jobId = jobIdFor(audioName, audioSize, lyrics);

  // Build a ReadableStream that emits SSE events as the job progresses.
  // An AbortController lets us cancel the whisper pipeline when the client
  // disconnects — completed chunks stay cached for resume on next run.
  const abort = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (name: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(sseEvent(name, data)));
        } catch {
          /* controller already closed — client disconnected */
        }
      };

      send("start", { jobId, audioName });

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
            signal: abort.signal,
            onProgress: (p) => {
              send("progress", {
                jobId,
                chunkIndex: p.chunkIndex,
                totalChunks: p.totalChunks,
                startOffset: p.startOffset,
                chunkDuration: p.chunkDuration,
                resumed: p.resumed,
                // 1-based completion fraction for UI progress bars
                completed: p.chunkIndex + 1,
                total: p.totalChunks || 1,
                percent: p.totalChunks
                  ? Math.round(((p.chunkIndex + 1) / p.totalChunks) * 100)
                  : 100,
              });
            },
            cleanupOnSuccess: true,
          }
        );
        send("result", { jobId, alignment, fromCache });
      } catch (e: any) {
        if (e?.name === "AbortError") {
          // Client disconnect — not an error. Already-completed chunks cached.
          return;
        }
        send("error", { jobId, message: e?.message ?? String(e) });
      } finally {
        // Release GPU resources after sync — pipeline reloads on next sync.
        await disposePipeline();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      // Client disconnected — abort the whisper pipeline. Per-chunk results
      // already written to disk remain and will be reused on resume.
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // disable proxy buffering
    },
  });
}
