import type {
  KaraokeTiming,
  OpenChordsDesktopApi,
  ProjectSnapshotResponse,
} from "@open-chords/contracts";
import { useEffect, useMemo, useState, useRef } from "react";

import { useFusionReady } from "./fusion-context.ts";
import type { WorkspaceContent } from "./workspace-content.ts";

export function timingProgress(state: KaraokeTiming["state"] | undefined) {
  switch (state) {
    case "queued":
      return "Preparing audio…";
    case "voice":
      return "Isolating vocals…";
    case "music":
      return "Matching words…";
    case "echora":
      return "Aligning syllables…";
    default:
      return undefined;
  }
}

// A derived playback layer. Editors and history keep their original supplied
// timing, and any line with a manual word correction takes precedence.
export function withCorrectedWords(
  content: WorkspaceContent,
  times: number[][],
  rate: number,
): WorkspaceContent {
  if (times.length !== content.lines.length) return content;
  const lines = content.lines.map((line, i) => {
    const row = times[i]!;
    if (!line.previewEligible || row.length !== line.tokens.length + 1) return line;
    const startSample = row[0]!,
      endSample = row.at(-1)!;
    return {
      ...line,
      startSample,
      endSample,
      previewEligible: false,
      corrected: true,
      tokens: line.tokens.map((token, j) => ({
        ...token,
        startSample: row[j]!,
        endSample: Math.min(row[j + 1]!, row[j]! + Math.round(rate * 2)),
      })),
    };
  });
  // A fallback to supplied timing can invalidate the preceding correction too.
  // Revisit that boundary until every surviving correction fits its neighbors.
  const timed = lines.flatMap((line, index) =>
    line.startSample !== null && line.endSample !== null ? [index] : [],
  );
  for (let i = 1; i < timed.length;) {
    const left = timed[i - 1]!,
      right = timed[i]!;
    if (
      lines[left]!.endSample! > lines[right]!.startSample! &&
      (lines[left] !== content.lines[left] || lines[right] !== content.lines[right])
    ) {
      lines[left] = content.lines[left]!;
      lines[right] = content.lines[right]!;
      i = Math.max(1, i - 1);
    } else i++;
  }
  return { ...content, lines };
}

export function useKaraokeTiming(
  api: OpenChordsDesktopApi,
  snapshot: ProjectSnapshotResponse,
  content: WorkspaceContent,
  enabled: boolean,
) {
  const { id: projectId, activeView, sampleRate } = snapshot.project;
  const lyricsDocumentId = activeView?.lyricsDocumentId;
  const alignmentId = activeView?.lyricsAlignmentId;
  const ready = useFusionReady();
  const eligible = content.lines.some((line) => line.previewEligible);
  const key = JSON.stringify([projectId, lyricsDocumentId, alignmentId]);
  const [result, setResult] = useState<{ key: string; timing: KaraokeTiming }>();
  const retryKey = useRef<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled || !eligible || !lyricsDocumentId || !alignmentId) return undefined;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (retry: boolean) => {
      try {
        const response = await api.alignment.perform({
          type: "karaoke",
          projectId,
          lyricsDocumentId,
          alignmentId,
          retry,
        });
        if (!active) return;
        if (response.type === "desktop.error" && response.code === "busy") {
          timer = setTimeout(() => void poll(retry), 1500);
          return;
        }
        if (retry && retryKey.current === key) retryKey.current = null;
        const timing = response.type === "alignment.result" ? response.karaoke : undefined;
        setResult({ key, timing: timing ?? { state: "unavailable" } });
        if (timing && !["failed", "unavailable", "ready"].includes(timing.state))
          timer = setTimeout(() => void poll(false), 2000);
      } catch {
        if (active) setResult({ key, timing: { state: "failed" } });
      }
    };
    if (retryKey.current !== key) retryKey.current = null;
    void poll(retryKey.current === key);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [ready, alignmentId, api, attempt, eligible, enabled, key, lyricsDocumentId, projectId]);
  const timing = result?.key === key && eligible ? result.timing : undefined;
  const playback = useMemo(
    () =>
      timing?.state === "ready" ? withCorrectedWords(content, timing.times, sampleRate) : content,
    [content, timing, sampleRate],
  );
  return {
    playback,
    state: timing?.state,
    retry: () => {
      retryKey.current = key;
      setAttempt((n) => n + 1);
    },
  };
}
