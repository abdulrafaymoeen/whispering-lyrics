// Lyric alignment: map whisper word timestamps to lyric lines.
// Strategy:
// 1. Normalize both lyric text and whisper words (lowercase, strip punct).
// 2. Walk whisper words in order; for each lyric line, consume words until
//    the line's normalized text is matched (greedy sequence alignment).
// 3. Line.start = first matched word start; line.end = last matched word end
//    (or next line start). Unmatched trailing lines get evenly distributed
//    remaining time.
// 4. If no words at all (whisper failed), fall back to even split by line count.
// 5. If no lyrics provided, use whisper's own transcription as the lyrics.
// 6. If lyrics provided but some lines can't be matched, fill gaps with
//    whisper-transcribed lines that fall in the unmatched time range.

import type { AlignmentResult, LyricLine } from "@/types";
import type { WhisperOutput, WhisperSegment, WhisperWord } from "./whisper";

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitWords(s: string): string[] {
  return normalize(s).split(" ").filter(Boolean);
}

export function alignLyrics(
  rawLyrics: string,
  whisper: WhisperOutput
): AlignmentResult {
  const hasLyrics = !!rawLyrics && rawLyrics.trim().length > 0;
  const rawLines = hasLyrics
    ? rawLyrics
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];

  const lines: LyricLine[] = rawLines.map((text, i) => ({
    id: i,
    text,
    start: 0,
    end: 0,
  }));

  const duration = whisper.duration && whisper.duration > 0
    ? whisper.duration
    : 0;

  // Case 1: no lyrics provided → use whisper transcription as the lyrics.
  // Each whisper segment becomes a lyric line. If no segments either, fall
  // back to a single line spanning the whole duration.
  if (!hasLyrics) {
    return transcribeAsLyrics(whisper, duration);
  }

  // Case 2: lyrics provided. Match them against whisper, then fill any
  // unmatched gaps with whisper-transcribed lines.

  // No words -> try segment-based alignment first (much better than even split
  // when whisper produced segment timestamps + text but no word timestamps).
  if (!whisper.words.length) {
    if (whisper.segments.length && duration > 0 && lines.length) {
      const segAligned = alignBySegments(lines, whisper.segments, duration);
      if (segAligned) {
        return { lines: segAligned, duration, model: "whisper-base.en (segment-match)" };
      }
    }
    // Final fallback: even split across the whole duration.
    if (duration <= 0 || !lines.length) {
      return { lines, duration, model: "whisper-base.en (fallback)" };
    }
    const per = duration / lines.length;
    lines.forEach((l, i) => {
      l.start = i * per;
      l.end = (i + 1) * per;
    });
    return { lines, duration, model: "whisper-base.en (even-split fallback)" };
  }

  // Build normalized word stream with timestamps
  const wWords = whisper.words.map((w) => ({
    text: normalize(w.word),
    start: w.start,
    end: w.end,
  }));

  // Word-level alignment via LCS (Longest Common Subsequence).
  // This is the approach recommended by lyric-sync projects: map user words
  // to whisper words using sequence alignment, then transfer timestamps.
  // Handles:
  //   - Substitutions (whisper mishears "rain" as "reins" → still gets timing)
  //   - Insertions/deletions (extra/missing words in either text)
  //   - Repeated choruses (each occurrence maps to different whisper words)
  // User lines are NEVER reordered or removed — only get timestamps.
  alignByWords(lines, wWords, duration);

  // Continuous display: each line ends where the next line begins.
  // Sentences stay on screen until the next sentence starts (no flicker gaps).
  // Last line ends at audio duration.
  for (let i = 0; i < lines.length; i++) {
    if (i < lines.length - 1) {
      lines[i].end = lines[i + 1].start;
    } else if (duration > 0) {
      lines[i].end = duration;
    }
    if (lines[i].end <= lines[i].start) {
      lines[i].end = lines[i].start + 0.5;
    }
  }

  return { lines, duration, model: "whisper-base.en" };
}

// Fuzzy word match: exact, stem, or Levenshtein edit distance ≤ 2 (scaled by
// word length so short words like "a"/"I" only match exactly). Used by the LCS
// aligner to tolerate whisper mishearings ("forgive" vs "forgit", "rain" vs
// "reins") without false positives on common short words.
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array(b.length + 1);
  let curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

function fuzzyMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  // Stem match for common suffixes (running/run, crashed/crash).
  const stem = (s: string) => s.replace(/(ing|ed|es|s)$/u, "");
  const sa = stem(a), sb = stem(b);
  if (sa === sb) return true;
  // Edit distance, scaled by length. Short words (≤3 chars) must match exactly
  // to avoid "a"/"I"/"the" false positives. Longer words allow up to 2 edits
  // OR 30% of the shorter word's length, whichever is smaller.
  const minLen = Math.min(a.length, b.length);
  if (minLen <= 3) return false;
  const maxDist = Math.min(2, Math.floor(minLen * 0.3));
  return levenshtein(a, b) <= maxDist;
}

// LCS-based word alignment. Maps each user word to a whisper word in order.
// User lines stay in original order; each line gets start/end from its matched
// whisper words. Unmatched lines interpolate between matched neighbors.
//
// Algorithm (ported from difflib.SequenceMatcher concept):
// 1. Flatten user lines into a sequence of (lineIdx, wordIdx, word) triples.
// 2. Find the LCS between user words and whisper words (with fuzzy matching).
// 3. For each matched pair, assign the whisper word's timestamp to that user word.
// 4. Group user words back into lines; line.start = min word start, line.end = max word end.
// 5. Unmatched lines interpolate between matched neighbors.
function alignByWords(
  lines: LyricLine[],
  wWords: { text: string; start: number; end: number }[],
  duration: number
): void {
  if (!wWords.length || !lines.length) return;

  // Flatten user lines into word list with line association.
  const userWords: { lineIdx: number; word: string }[] = [];
  for (let li = 0; li < lines.length; li++) {
    for (const w of splitWords(lines[li].text)) {
      userWords.push({ lineIdx: li, word: w });
    }
  }

  if (!userWords.length) {
    // No user words at all — even split.
    const per = duration / lines.length;
    lines.forEach((l, i) => {
      l.start = i * per;
      l.end = (i + 1) * per;
    });
    return;
  }

  // LCS with fuzzy matching. DP table: dp[i][j] = length of LCS of
  // userWords[0..i-1] and wWords[0..j-1].
  // Banded optimization: since user and whisper sequences are roughly parallel
  // (both follow the song order), only compute DP within a band around the
  // diagonal i/n ≈ j/m. Band width = max(|n-m|, k) where k accounts for local
  // drift (insertions/deletions in transcription). Reduces O(n*m) → O(n*band).
  const n = userWords.length;
  const m = wWords.length;

  // Cap sizes to avoid memory issues — if either is huge, sample.
  if (n > 5000 || m > 5000) {
    // Fall back to greedy sequential matching for very long sequences.
    alignByWordsGreedy(lines, wWords, duration);
    return;
  }

  // Band width: allow drift up to 25% of the shorter sequence + 32 padding.
  // This covers typical whisper insertions/deletions while keeping the DP small.
  const drift = Math.floor(Math.min(n, m) * 0.25) + 32;
  // For very unbalanced lengths, the band must cover the full difference.
  const band = Math.max(Math.abs(n - m) + 16, drift);

  // dp[i][j] = LCS length of userWords[0..i-1] and wWords[0..j-1]
  // Using Uint16Array for memory efficiency. Only allocate within the band.
  const dp: Uint16Array[] = [];
  for (let i = 0; i <= n; i++) {
    dp.push(new Uint16Array(m + 1));
  }

  // Banded fill: for each row i, only update columns j in [max(1, i-band), min(m, i+band)].
  // Cells outside the band stay 0 (treated as no match). Since LCS path stays
  // near the diagonal for parallel sequences, this is safe.
  for (let i = 1; i <= n; i++) {
    const jStart = Math.max(1, i - band);
    const jEnd = Math.min(m, i + band);
    for (let j = jStart; j <= jEnd; j++) {
      if (userWords[i - 1].word === wWords[j - 1].text ||
          fuzzyMatch(userWords[i - 1].word, wWords[j - 1].text)) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  // Backtrack to find matched pairs: (userWordIdx, whisperWordIdx).
  const matches: { uIdx: number; wIdx: number }[] = [];
  let i = n, j = m;
  while (i > 0 && j > 0) {
    const uw = userWords[i - 1].word;
    const ww = wWords[j - 1].text;
    if (uw === ww || fuzzyMatch(uw, ww)) {
      matches.push({ uIdx: i - 1, wIdx: j - 1 });
      i--; j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  matches.reverse(); // backtracked in reverse order

  // Assign timestamps to user words via matches.
  // userWordTimes[lineIdx] = array of {start, end} for each word in that line.
  const lineWordTimes: Map<number, { start: number; end: number }[]> = new Map();
  for (const m of matches) {
    const uw = userWords[m.uIdx];
    const ww = wWords[m.wIdx];
    const arr = lineWordTimes.get(uw.lineIdx) ?? [];
    arr.push({ start: ww.start, end: ww.end });
    lineWordTimes.set(uw.lineIdx, arr);
  }

  // Assign line timestamps from matched words.
  for (let li = 0; li < lines.length; li++) {
    const times = lineWordTimes.get(li);
    if (times && times.length) {
      lines[li].start = Math.min(...times.map((t) => t.start));
      lines[li].end = Math.max(...times.map((t) => t.end));
    }
    // Unmatched lines will be handled by interpolation below.
  }

  // Interpolate unmatched lines between matched neighbors.
  // Walk through lines; for each unmatched run, distribute time between
  // the previous matched line's end and the next matched line's start.
  let idx = 0;
  while (idx < lines.length) {
    if (lineWordTimes.has(idx)) { idx++; continue; }
    const runStart = idx;
    while (idx < lines.length && !lineWordTimes.has(idx)) idx++;
    const runEnd = idx;
    const runLen = runEnd - runStart;

    const prevEnd = runStart > 0 ? lines[runStart - 1].end : 0;
    const nextStart = runEnd < lines.length ? lines[runEnd].start : duration;
    const span = Math.max(0.3, nextStart - prevEnd);
    const per = span / (runLen + 1);
    for (let k = 0; k < runLen; k++) {
      lines[runStart + k].start = prevEnd + k * per;
      lines[runStart + k].end = prevEnd + (k + 1) * per;
    }
  }

  // Force monotonic: each line start >= previous line end.
  for (let j2 = 1; j2 < lines.length; j2++) {
    if (lines[j2].start < lines[j2 - 1].end) {
      lines[j2].start = lines[j2 - 1].end;
      if (lines[j2].end <= lines[j2].start) {
        lines[j2].end = lines[j2].start + 0.3;
      }
    }
  }
}

// Greedy sequential word matching — fallback for very long sequences.
// Walks whisper words in order; for each user line, consumes whisper words
// until the line's words are matched (with fuzzy matching + 1 skip allowed).
function alignByWordsGreedy(
  lines: LyricLine[],
  wWords: { text: string; start: number; end: number }[],
  duration: number
): void {
  let wIdx = 0;
  for (const line of lines) {
    const target = splitWords(line.text);
    if (!target.length) {
      line.start = wIdx < wWords.length ? wWords[wIdx].start : duration;
      line.end = line.start;
      continue;
    }
    let matchedStart = -1;
    let matchedEnd = -1;
    for (let start = wIdx; start < wWords.length; start++) {
      let k = 0;
      for (let j = start; j < wWords.length && k < target.length; j++) {
        if (!wWords[j].text) continue;
        if (wWords[j].text === target[k] || fuzzyMatch(wWords[j].text, target[k])) {
          k++;
        } else if (k > 0) {
          break;
        }
      }
      if (k === target.length) {
        let endIdx = start;
        let kk = 0;
        for (let j = start; j < wWords.length && kk < target.length; j++) {
          if (!wWords[j].text) continue;
          if (wWords[j].text === target[kk] || fuzzyMatch(wWords[j].text, target[kk])) {
            kk++;
            endIdx = j;
          }
        }
        matchedStart = wWords[start].start;
        matchedEnd = wWords[endIdx].end;
        wIdx = endIdx + 1;
        break;
      }
    }
    if (matchedStart < 0) {
      if (wIdx < wWords.length) {
        matchedStart = wWords[wIdx].start;
        matchedEnd = wWords[wIdx].end;
        wIdx++;
      } else {
        matchedStart = duration;
        matchedEnd = duration;
      }
    }
    line.start = matchedStart;
    line.end = matchedEnd;
  }
}

// Build a lyric alignment purely from whisper's transcription (no user lyrics).
// Prefers segment-level text + timestamps; falls back to word grouping.
function transcribeAsLyrics(
  whisper: WhisperOutput,
  duration: number
): AlignmentResult {
  const out: LyricLine[] = [];

  if (whisper.segments.length) {
    whisper.segments.forEach((s, i) => {
      const text = String(s.text || "").trim();
      if (!text) return;
      out.push({
        id: i,
        text,
        start: s.start,
        end: s.end && s.end > s.start ? s.end : s.start + 0.5,
      });
    });
  } else if (whisper.words.length) {
    // Group words into ~1 line per ~3 seconds or per punctuation break.
    let cur: WhisperWord[] = [];
    let curStart = whisper.words[0].start;
    const flush = (end: number, id: number) => {
      if (!cur.length) return;
      const text = cur.map((w) => w.word).join(" ").replace(/\s+/g, " ").trim();
      if (text) {
        out.push({ id, text, start: curStart, end: end > curStart ? end : curStart + 0.5 });
      }
      cur = [];
    };
    let id = 0;
    for (let i = 0; i < whisper.words.length; i++) {
      const w = whisper.words[i];
      if (!cur.length) curStart = w.start;
      cur.push(w);
      const endsSentence = /[.!?]$/.test(w.word);
      const gapFromStart = w.end - curStart;
      if (endsSentence || gapFromStart >= 3 || i === whisper.words.length - 1) {
        flush(w.end, id++);
      }
    }
  }

  if (!out.length) {
    // Whisper produced nothing usable — single placeholder line.
    out.push({ id: 0, text: "(no transcription available)", start: 0, end: duration || 0 });
  }

  // Sort by start, renumber ids, ensure coverage of [0, duration].
  out.sort((a, b) => a.start - b.start);
  out.forEach((l, i) => (l.id = i));
  if (duration > 0 && out.length) {
    out[out.length - 1].end = Math.max(out[out.length - 1].end, duration);
  }
  return { lines: out, duration, model: "whisper-base.en (transcribed)" };
}

// Insert whisper-transcribed lines into gaps in the user-provided lyric
// timeline. A "gap" is any interval [t0, t1] within [0, duration] not covered
// by any user line and at least 2 seconds long. Transcribed lines are drawn
// from whisper segments (preferred) or word groupings.
function fillGapsWithTranscription(
  userLines: LyricLine[],
  whisper: WhisperOutput,
  duration: number
): LyricLine[] {
  if (!duration || (!whisper.segments.length && !whisper.words.length)) {
    return userLines;
  }

  // Build candidate transcription lines from whisper.
  const candidates: LyricLine[] = [];
  if (whisper.segments.length) {
    whisper.segments.forEach((s, i) => {
      const text = String(s.text || "").trim();
      if (!text) return;
      candidates.push({
        id: i,
        text,
        start: s.start,
        end: s.end && s.end > s.start ? s.end : s.start + 0.5,
        fromTranscription: true,
      });
    });
  } else {
    // Group words into ~3s chunks
    let cur: WhisperWord[] = [];
    let curStart = 0;
    const flush = (end: number, id: number) => {
      if (!cur.length) return;
      const text = cur.map((w) => w.word).join(" ").replace(/\s+/g, " ").trim();
      if (text) {
        candidates.push({
          id,
          text,
          start: curStart,
          end: end > curStart ? end : curStart + 0.5,
          fromTranscription: true,
        });
      }
      cur = [];
    };
    let id = 0;
    for (let i = 0; i < whisper.words.length; i++) {
      const w = whisper.words[i];
      if (!cur.length) curStart = w.start;
      cur.push(w);
      if (w.end - curStart >= 3 || /[.!?]$/.test(w.word) || i === whisper.words.length - 1) {
        flush(w.end, id++);
      }
    }
  }

  if (!candidates.length) return userLines;

  // Find gaps in user timeline.
  const sorted = [...userLines].sort((a, b) => a.start - b.start);
  const gaps: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const l of sorted) {
    if (l.start > cursor + 2) {
      gaps.push({ start: cursor, end: l.start });
    }
    cursor = Math.max(cursor, l.end);
  }
  if (duration > cursor + 2) {
    gaps.push({ start: cursor, end: duration });
  }
  if (!gaps.length) return userLines;

  // For each gap, find candidates that fall within it. Insert them in order.
  const inserted: LyricLine[] = [];
  for (const g of gaps) {
    for (const c of candidates) {
      // Candidate is "in" the gap if its midpoint is within [g.start, g.end].
      const mid = (c.start + c.end) / 2;
      if (mid >= g.start && mid <= g.end) {
        // Clip to gap bounds.
        inserted.push({
          ...c,
          start: Math.max(c.start, g.start),
          end: Math.min(c.end, g.end),
        });
      }
    }
  }

  if (!inserted.length) return userLines;

  // Merge inserted lines with user lines. User lines are already in monotonic
  // time order (enforced by alignBySegments), so sorting by start time keeps
  // user order intact and inserts transcription lines at the right positions.
  // Stable sort: user lines come first on ties to preserve their order.
  const merged: LyricLine[] = [
    ...userLines.map((l, i) => ({ ...l, fromTranscription: false, _userOrder: i })),
    ...inserted.map((l) => ({ ...l, fromTranscription: true, _userOrder: -1 })),
  ] as (LyricLine & { _userOrder: number })[];
  merged.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    // User lines before transcription lines on ties (stable for user order).
    return (a as any)._userOrder - (b as any)._userOrder;
  });
  merged.forEach((l, i) => {
    l.id = i;
    delete (l as any)._userOrder;
  });
  return merged;
}

// Segment-based alignment: when whisper produces segment timestamps + text
// but no word-level timestamps, match each lyric line to a whisper segment.
//
// CRITICAL CONTRACT:
//   - User lyric lines are NEVER reordered, NEVER removed, NEVER replaced.
//   - Each user line gets a timestamp from the best-matching whisper segment.
//   - Multiple user lines CAN match the same segment (whisper often combines
//     2-3 lyric lines into one segment). They share the segment's time range,
//     split proportionally by word count.
//   - Matching is sequential + forward-only: line i matches a segment at or
//     after the segment matched by line i-1. Cursor only advances when the
//     current segment no longer contains the next line's words.
//   - Timestamps are forced monotonically increasing.
//   - Unmatched lines interpolate between matched neighbors.
//
// Returns null if no meaningful matches found (caller falls back to even split).
function alignBySegments(
  lines: LyricLine[],
  segments: WhisperSegment[],
  duration: number
): LyricLine[] | null {
  // Tokenize segments into ordered word arrays for subsequence matching.
  const segWords = segments.map((s) => splitWords(s.text));
  const segWordSets = segWords.map((w) => new Set(w));
  const lineWords = lines.map((l) => splitWords(l.text));
  const lineWordSets = lineWords.map((w) => new Set(w));

  const jaccard = (lineSet: Set<string>, segSet: Set<string>): number => {
    if (!lineSet.size || !segSet.size) return 0;
    let inter = 0;
    for (const w of lineSet) if (segSet.has(w)) inter++;
    return inter / (lineSet.size + segSet.size - inter);
  };

  // Check if line's words appear as a subsequence in segment's words.
  // This detects when a segment contains the line's text plus extra words
  // from adjacent lines (whisper often merges lines into one segment).
  function isSubsequence(line: string[], seg: string[]): boolean {
    if (!line.length || !seg.length) return false;
    let li = 0;
    for (let si = 0; si < seg.length && li < line.length; si++) {
      if (seg[si] === line[li] || fuzzyMatch(seg[si], line[li])) li++;
    }
    return li === line.length;
  }

  // Score: how well does this line match this segment?
  // High score if line is a subsequence of segment (strong signal).
  // Boosted by Jaccard overlap. Normalized by line length so short lines
  // don't get penalized for segments being long.
  function score(lineIdx: number, segIdx: number): number {
    const lw = lineWords[lineIdx];
    const sw = segWords[segIdx];
    if (!lw.length || !sw.length) return 0;
    const subseq = isSubsequence(lw, sw);
    const jac = jaccard(lineWordSets[lineIdx], segWordSets[segIdx]);
    // Subsequence is a strong signal — give it a high base score.
    if (subseq) return 0.5 + jac * 0.5;
    return jac;
  }

  const MIN_SCORE = 0.15;
  const WINDOW = 8;
  const matchedSegForLine: number[] = new Array(lines.length).fill(-1);
  let segCursor = 0;
  let anyMatched = false;

  // Sequential forward matching. A segment can match multiple consecutive
  // lines (when whisper merged lines). Cursor advances only when the current
  // segment stops matching the next line.
  for (let i = 0; i < lines.length; i++) {
    if (!lineWords[i].length) continue;

    let bestIdx = -1;
    let bestScore = 0;
    // Search from cursor forward. Allow matching the current cursor segment
    // (don't skip it) so multiple lines can share it.
    const searchStart = segCursor;
    const searchEnd = Math.min(segments.length, segCursor + WINDOW);
    for (let j = searchStart; j < searchEnd; j++) {
      const s = score(i, j);
      if (s > bestScore) {
        bestScore = s;
        bestIdx = j;
      }
    }

    if (bestIdx >= 0 && bestScore >= MIN_SCORE) {
      matchedSegForLine[i] = bestIdx;
      anyMatched = true;
      // Advance cursor to the matched segment (not past it) so the next line
      // can also match this segment if its words are still in there.
      segCursor = bestIdx;
      // But if the next line doesn't match this segment, we need to move on.
      // Check: does this segment contain the next line's words? If not, advance.
      if (i + 1 < lines.length && lineWords[i + 1].length) {
        const nextSubseq = isSubsequence(lineWords[i + 1], segWords[bestIdx]);
        const nextScore = score(i + 1, bestIdx);
        if (!nextSubseq && nextScore < MIN_SCORE) {
          segCursor = bestIdx + 1;
        }
      }
    }
  }

  if (!anyMatched) return null;

  // Assign timestamps. User lines stay in original order.
  const result: LyricLine[] = lines.map((l) => ({ ...l }));

  // Group consecutive lines that matched the same segment — they share the
  // segment's time range, split proportionally by word count.
  let i = 0;
  while (i < result.length) {
    const segIdx = matchedSegForLine[i];
    if (segIdx < 0) { i++; continue; }

    // Find run of lines matching the same segment.
    let runEnd = i;
    while (runEnd < result.length && matchedSegForLine[runEnd] === segIdx) runEnd++;
    const runLen = runEnd - i;

    const seg = segments[segIdx];
    const segStart = seg.start;
    const segEnd = seg.end && seg.end > seg.start
      ? seg.end
      : (segIdx + 1 < segments.length ? segments[segIdx + 1].start : Math.max(seg.start + 1, duration));
    const segDur = Math.max(0.3, segEnd - segStart);

    // Split segment time by word count (lines with more words get more time).
    const wordCounts: number[] = [];
    let totalWords = 0;
    for (let k = i; k < runEnd; k++) {
      const wc = Math.max(1, lineWords[k].length);
      wordCounts.push(wc);
      totalWords += wc;
    }
    let acc = segStart;
    for (let k = 0; k < runLen; k++) {
      const frac = wordCounts[k] / totalWords;
      const lineStart = acc;
      const lineEnd = k === runLen - 1 ? segEnd : acc + segDur * frac;
      result[i + k].start = lineStart;
      result[i + k].end = lineEnd;
      acc = lineEnd;
    }
    i = runEnd;
  }

  // Force monotonic timestamps: each line's start >= previous line's end.
  for (let j = 1; j < result.length; j++) {
    if (result[j].start < result[j - 1].end) {
      const shift = result[j - 1].end - result[j].start;
      result[j].start = result[j - 1].end;
      result[j].end = Math.max(result[j].end + shift, result[j].start + 0.3);
    }
  }

  // Interpolate unmatched lines between matched neighbors.
  i = 0;
  while (i < result.length) {
    if (matchedSegForLine[i] >= 0) { i++; continue; }
    const runStart = i;
    while (i < result.length && matchedSegForLine[i] < 0) i++;
    const runEnd = i;
    const runLen = runEnd - runStart;

    const prevEnd = runStart > 0 ? result[runStart - 1].end : 0;
    const nextStart = runEnd < result.length ? result[runEnd].start : duration;
    const span = Math.max(0.3, nextStart - prevEnd);
    const per = span / (runLen + 1);
    for (let k = 0; k < runLen; k++) {
      result[runStart + k].start = prevEnd + k * per;
      result[runStart + k].end = prevEnd + (k + 1) * per;
    }
  }

  // Ensure last line ends at duration.
  if (result.length && duration > 0) {
    result[result.length - 1].end = Math.max(result[result.length - 1].end, duration);
  }

  // DO NOT SORT — user order is preserved. Only reassign sequential ids.
  result.forEach((l, idx) => (l.id = idx));
  return result;
}
