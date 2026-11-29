import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import { splitVideo } from "@/lib/ffmpeg";
import type { SplitRequest } from "@/types";

export const runtime = "nodejs";
export const maxDuration = 1800;

const OUTPUTS = path.join(process.cwd(), "outputs");

function safeName(base: string, name: string): string | null {
  const full = path.normalize(path.join(base, name));
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

export async function POST(req: NextRequest) {
  const body = (await req.json()) as SplitRequest;
  if (!body.inputName || !body.segmentDuration) {
    return NextResponse.json({ error: "inputName and segmentDuration required" }, { status: 400 });
  }
  // Clamp segmentDuration server-side (client clamps 5-120 too).
  const segmentDuration = Math.max(5, Math.min(120, body.segmentDuration));
  // Validate inputName stays inside OUTPUTS
  if (!safeName(OUTPUTS, body.inputName)) {
    return NextResponse.json({ error: "invalid input name" }, { status: 400 });
  }
  const folderName = body.outputFolder || `split_${body.inputName.replace(/\.[^.]+$/, "")}_${segmentDuration}s_${Date.now()}`;
  // Validate outputFolder stays inside OUTPUTS
  if (!safeName(OUTPUTS, folderName)) {
    return NextResponse.json({ error: "invalid output folder" }, { status: 400 });
  }
  try {
    const result = await splitVideo(body.inputName, segmentDuration, folderName);
    return NextResponse.json(result);
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? String(e) }, { status: 500 });
  }
}
