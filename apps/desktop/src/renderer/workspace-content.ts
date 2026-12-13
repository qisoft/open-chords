import {
  presentChord,
  materializeEffectiveTimeline,
  isLyricAnnotation,
  type ProjectContract,
} from "@open-chords/domain";

import { chordLabel } from "./workspace-timeline.ts";

type Timed = { startSample: number | null; endSample: number | null };
export type WorkspaceLyricToken = Timed & {
  id: string;
  text: string;
  suffix: string;
  chordLabels: string[];
};
export type WorkspaceLyricLine = Timed & {
  id: string;
  text: string;
  prefix: string;
  manuallyUntimed?: boolean;
  previewEligible?: boolean;
  estimated?: boolean;
  corrected?: boolean;
  tokens: WorkspaceLyricToken[];
  needsReview?: boolean;
  state: string;
};

export function karaokeLines(lines: WorkspaceLyricLine[]) {
  // Supplied and corrected line boundaries take precedence over word-derived cues.
  const cues: WorkspaceLyricLine[] = [];
  let previousEnd = 0;
  let next = 0;
  for (const [i, line] of lines.entries()) {
    if (line.manuallyUntimed) continue;
    if (line.startSample !== null && line.endSample !== null) {
      if (line.endSample > line.startSample) {
        cues.push(line);
        previousEnd = Math.max(previousEnd, line.endSample);
      }
      continue;
    }
    next = Math.max(next, i + 1);
    while (next < lines.length && lines[next]!.startSample === null) next++;
    const timed = line.tokens.filter((t) => t.startSample !== null && t.endSample !== null);
    const startSample = timed[0]?.startSample;
    const endSample = timed.at(-1)?.endSample;
    if (
      startSample == null ||
      endSample == null ||
      startSample < previousEnd ||
      endSample <= startSample ||
      endSample > (lines[next]?.startSample ?? Infinity)
    )
      continue;
    cues.push({ ...line, startSample, endSample });
    previousEnd = endSample;
  }
  return cues.sort((a, b) => a.startSample! - b.startSample!);
}

export function buildWorkspaceContent(project: ProjectContract) {
  const effective = project.activeView === null ? null : materializeEffectiveTimeline(project);
  const document = project.lyricsDocuments.find(
    ({ id }) => id === project.activeView?.lyricsDocumentId,
  );
  const alignment = effective?.lyricsAlignment;
  const lineTiming = new Map(alignment?.lineOccurrences.map((line) => [line.lineId, line.timing]));
  const tokenTiming = new Map(alignment?.occurrences.map((token) => [token.tokenId, token.timing]));
  const chords = effective?.chordEvents ?? [];
  const lines: WorkspaceLyricLine[] = (document?.lines ?? []).map((line) => {
    const text = document!.text.slice(line.startOffset, line.endOffset);
    const lineMatch = lineTiming.get(line.id);
    const tokens = document!.tokens.filter((token) => token.lineId === line.id);
    return {
      id: line.id,
      text,
      manuallyUntimed:
        lineMatch?.state === "unmatched" && lineMatch.reasonCode === "user_marked_unmatched",
      ...(lineMatch?.state === "matched" &&
      !isLyricAnnotation(text) &&
      !lineMatch.assertion.reasonCodes.includes("user_authored") &&
      tokens.length > 0 &&
      document!.suppliedTimingKind === "line" &&
      !alignment?.provenance &&
      tokens.every((token) => {
        const timing = tokenTiming.get(token.id);
        return timing?.state === "unmatched" && timing.reasonCode === "untimed_reference";
      })
        ? { previewEligible: true }
        : {}),
      prefix: document!.text.slice(line.startOffset, tokens[0]?.startOffset ?? line.endOffset),
      startSample: lineMatch?.state === "matched" ? lineMatch.startSample : null,
      endSample: lineMatch?.state === "matched" ? lineMatch.endSample : null,
      needsReview: tokens.some((token) => {
        const match = tokenTiming.get(token.id);
        return match?.state === "matched" && match.assertion.state === "low_confidence";
      }),
      state: lineMatch?.state === "matched" ? lineMatch.assertion.state : "untimed",
      tokens: tokens.map((token, index) => {
        const timing = tokenTiming.get(token.id);
        return {
          id: token.id,
          text: token.text,
          suffix: document!.text.slice(
            token.endOffset,
            tokens[index + 1]?.startOffset ?? line.endOffset,
          ),
          startSample: timing?.state === "matched" ? timing.startSample : null,
          endSample: timing?.state === "matched" ? timing.endSample : null,
          chordLabels:
            timing?.state === "matched"
              ? chords
                  .filter(
                    (chord) =>
                      chord.assertion.state !== "abstained" &&
                      chord.startSample < timing.endSample &&
                      chord.endSample > timing.startSample,
                  )
                  .map((chord) =>
                    chordLabel(presentChord(chord.value, project.activeView!.presentation)),
                  )
              : [],
        };
      }),
    };
  });
  // A section name is not proof of absent vocals. Only show instrumental candidates
  // without overlapping matched lyrics; never infer timing for untimed words.
  const instrumentals = (effective?.sectionRegions ?? [])
    .filter(
      (section) =>
        ["intro", "interlude", "outro", "solo"].includes(section.label) &&
        section.assertion.state !== "abstained" &&
        (document === undefined ||
          (alignment !== undefined &&
            !lines.some(
              (line) =>
                line.startSample !== null &&
                line.endSample !== null &&
                line.startSample < section.endSample &&
                line.endSample > section.startSample,
            ))),
    )
    .map((section) => ({
      id: section.id,
      label: section.label,
      startSample: section.startSample,
      endSample: section.endSample,
      chordLabels: chords
        .filter(
          (chord) => chord.startSample < section.endSample && chord.endSample > section.startSample,
        )
        .map((chord) =>
          chord.assertion.state === "abstained"
            ? "Unknown chord"
            : chordLabel(presentChord(chord.value, project.activeView!.presentation)),
        ),
    }));
  return { lines, instrumentals, lyricsLanguage: document?.language };
}

export type WorkspaceContent = ReturnType<typeof buildWorkspaceContent>;
