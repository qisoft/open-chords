import { chordSymbol, type ProjectContract } from "@open-chords/domain";

import type { ProjectLibrary } from "./project-library.ts";

type Revision = ProjectContract["analysisRevisions"][number];
type Chord = Revision["timeline"]["chordEvents"][number];
function label(event: Chord | undefined) {
  return !event || event.assertion.state === "abstained" ? "?" : chordSymbol(event.value);
}
export function songComparison(
  stored: Awaited<ReturnType<ProjectLibrary["readProject"]>>,
  revisionId: string,
) {
  const project = stored.envelope.payload;
  const find = (id: string | undefined) => {
    const revision = project.analysisRevisions.find((item) => item.id === id);
    if (!revision) throw new Error("Missing analysis revision");
    return revision;
  };
  const before = find(project.activeView?.analysisRevisionId);
  const after = find(revisionId);
  const describe = (revision: Revision) => {
    const manifest = stored.records.analysisManifests.find(
      (item) => item.analysisRevisionId === revision.id,
    )?.manifest;
    const chords = revision.timeline.chordEvents;
    const coverage = (state: "low_confidence" | "all") =>
      Math.round(
        (chords.reduce(
          (total, e) =>
            total +
            (e.assertion.state !== "abstained" && (state === "all" || e.assertion.state === state)
              ? e.endSample - e.startSample
              : 0),
          0,
        ) *
          100) /
          project.durationSamples,
      );
    const details = manifest
      ? [
          manifest.recipe.profile.name +
            " · " +
            manifest.recipe.components
              .slice(0, 3)
              .map((c) => c.id + " " + c.version)
              .join(", ") +
            " · recipe " +
            manifest.candidateIdentity.recipeHash.slice(7, 19),
          "Warnings (" +
            manifest.warnings.length +
            ") " +
            manifest.warnings
              .slice(0, 2)
              .map((w) => w.slice(0, 120))
              .join(" · "),
        ]
      : ["Recipe and warnings unavailable"];
    return [
      chords.length +
        " events · " +
        coverage("all") +
        "% covered · " +
        coverage("low_confidence") +
        "% low confidence",
      ...details,
    ].join("\n");
  };
  const previous = before.timeline.chordEvents,
    next = after.timeline.chordEvents;
  const points = [
    ...new Set([...previous, ...next].flatMap((e) => [e.startSample, e.endSample])),
  ].sort((a, b) => a - b);
  const changes: string[] = [];
  let i = 0,
    j = 0;
  for (const at of points) {
    while (previous[i] && previous[i]!.endSample <= at) i++;
    while (next[j] && next[j]!.endSample <= at) j++;
    const a = previous[i],
      b = next[j];
    const left = label(a && a.startSample <= at ? a : undefined),
      right = label(b && b.startSample <= at ? b : undefined);
    if (left !== right)
      changes.push((at / project.sampleRate).toFixed(2) + "s " + left + " → " + right);
  }
  return [
    changes.length
      ? "Changed intervals (" + changes.length + ") · " + changes.slice(0, 5).join(", ")
      : "Same chord labels and timing.",
    "Current · " + describe(before),
    "New · " + describe(after),
    "Both versions stay saved. Switching starts an empty edit layer and may require reviewing your practice loop.",
  ].join("\n\n");
}
