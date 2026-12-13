import { readFileSync } from "node:fs";

import { materializeEffectiveTimeline, parseProjectContract } from "@open-chords/domain";
import { expect, it } from "vitest";

import { createEditorDraft } from "../apps/desktop/src/renderer/editor-draft.ts";

function projectFixture() {
  const fixture = JSON.parse(
    readFileSync(
      new URL("../packages/testkit/contracts/v1/valid/project-envelope.json", import.meta.url),
      "utf8",
    ),
  );
  return parseProjectContract(fixture.payload);
}

it("isolates chord changes in one session and resets to the committed base", () => {
  const project = projectFixture();
  const before = materializeEffectiveTimeline(project);
  const draft = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: ["chord_am7_e"],
  });
  draft.setChord("chord_am7_e", { kind: "no_chord" });
  expect(draft.store.getState().dirty).toBe(true);
  expect(materializeEffectiveTimeline(project)).toEqual(before);
  const second = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: ["chord_am7_e"],
  });
  expect(second.store.getState().dirty).toBe(false);
  expect(draft.transaction("transaction_draft").operations).toEqual([
    { type: "replace_chord_value", eventId: "chord_am7_e", value: { kind: "no_chord" } },
  ]);
  draft.reset();
  expect(draft.store.getState().dirty).toBe(false);
  expect(draft.store.getState().events[0]?.value).toEqual(before.chordEvents[0]?.value);
});

it("validates duration conflicts and reorders stable identities before one atomic transaction", () => {
  const project = projectFixture();
  const before = materializeEffectiveTimeline(project);
  const draft = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: before.chordEvents.map((event) => event.id),
  });
  draft.setDuration("chord_am7_e", 4000);
  expect(draft.store.getState().errors.length).toBeGreaterThan(0);
  expect(() => draft.transaction("transaction_invalid")).toThrow("Draft is not ready to save");
  expect(materializeEffectiveTimeline(project)).toEqual(before);
  draft.reset();
  draft.move("chord_am7_e", "chord_g7", "after");
  const transaction = draft.transaction("transaction_reorder");
  const edited = structuredClone(project);
  edited.editLayers[0]!.transactions.push(transaction);
  edited.activeView!.editHistoryPosition = edited.editLayers[0]!.transactions.length;
  const result = materializeEffectiveTimeline(parseProjectContract(edited));
  expect(result.chordEvents.map((event) => event.id)).toEqual([
    "chord_c_sharp",
    "chord_n",
    "chord_g7",
    "chord_am7_e",
  ]);
  expect(result.chordEvents.at(-1)).toMatchObject({ startSample: 40000, endSample: 48000 });
  expect(edited.analysisRevisions).toEqual(project.analysisRevisions);
});

it("invalidates a session across committed revisions and uses actual metrical capacity", () => {
  const project = projectFixture();
  const draft = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: ["chord_am7_e"],
  });
  expect(draft.durationOptions("chord_am7_e")).toContainEqual({
    label: "Whole bar",
    samples: 8000,
  });
  const three = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: ["chord_c_sharp"],
  });
  expect(three.durationOptions("chord_c_sharp")).toContainEqual({
    label: "Whole bar",
    samples: 24000,
  });
  draft.setChord("chord_am7_e", { kind: "no_chord" });
  draft.reconcile({
    project,
    projectRevisionId: "projectrevision_changed",
    targetIds: ["chord_am7_e"],
  });
  expect(draft.store.getState().stale).toBe(true);
  expect(() => draft.transaction("transaction_stale")).toThrow("Draft is not ready to save");
  draft.reset();
  expect(draft.store.getState().stale).toBe(true);
  expect(draft.store.getState().dirty).toBe(false);
});

it("rejects off-subdivision boundaries even when durations fill the saved span", () => {
  const project = projectFixture();
  const draft = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: materializeEffectiveTimeline(project).chordEvents.map(({ id }) => id),
  });
  draft.setDuration("chord_am7_e", 8001);
  draft.setDuration("chord_c_sharp", 11999);
  expect(draft.store.getState().errors).toContain(
    "New boundaries must snap to a quarter-beat subdivision.",
  );
  expect(() => draft.transaction("transaction_unsnapped")).toThrow("Draft is not ready to save");
  draft.setDuration("chord_am7_e", 16000);
  draft.setDuration("chord_c_sharp", 4000);
  expect(draft.store.getState().errors).toEqual([]);
  expect(draft.transaction("transaction_snapped").operations[0]).toMatchObject({
    type: "replace_chord_sequence",
  });
});

it("explicitly reviews an unchanged chord without overwriting machine evidence", () => {
  const project = projectFixture();
  const before = materializeEffectiveTimeline(project);
  const draft = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: ["chord_g7"],
  });
  draft.markReviewed("chord_g7");
  expect(draft.store.getState().dirty).toBe(true);
  const transaction = draft.transaction("transaction_reviewed");
  const edited = structuredClone(project);
  edited.editLayers[0]!.transactions.push(transaction);
  edited.activeView!.editHistoryPosition = edited.editLayers[0]!.transactions.length;
  const result = materializeEffectiveTimeline(parseProjectContract(edited));
  expect(result.chordEvents[3]!.value).toEqual(before.chordEvents[3]!.value);
  expect(result.chordEvents[3]!.assertion).toMatchObject({
    state: "asserted",
    reasonCodes: ["user_authored"],
  });
  expect(edited.analysisRevisions).toEqual(project.analysisRevisions);
  draft.reset();
  expect(draft.store.getState().dirty).toBe(false);
});

it("treats choosing an abstained candidate as an explicit user assertion", () => {
  const project = projectFixture();
  const candidate = materializeEffectiveTimeline(project).chordEvents[1]!;
  expect(candidate.assertion.state).toBe("abstained");
  const draft = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: [candidate.id],
  });
  draft.setChord(candidate.id, candidate.value);
  expect(draft.store.getState().dirty).toBe(true);
  expect(draft.transaction("transaction_asserted").operations).toEqual([
    { type: "replace_chord_value", eventId: candidate.id, value: candidate.value },
  ]);
});

it("invalidates a dirty draft when the active view disappears", () => {
  const project = projectFixture();
  const draft = createEditorDraft({
    project,
    projectRevisionId: "projectrevision_base",
    targetIds: ["chord_am7_e"],
  });
  draft.setChord("chord_am7_e", { kind: "no_chord" });
  const next = structuredClone(project);
  next.activeView = null;
  expect(() =>
    draft.reconcile({ project: next, projectRevisionId: "projectrevision_changed", targetIds: [] }),
  ).not.toThrow();
  expect(draft.store.getState().stale).toBe(true);
  expect(() => draft.transaction("transaction_stale")).toThrow("Draft is not ready to save");
  draft.reset();
  expect(draft.store.getState().stale).toBe(true);
});

function unmeteredDraft(count: number) {
  const project = projectFixture();
  const revision = project.analysisRevisions[1]!;
  const layer = project.editLayers[1]!;
  project.analysisRevisions = [revision];
  project.editLayers = [layer];
  project.lyricsDocuments = [];
  project.lyricsAlignments = [];
  project.activeView = {
    analysisRevisionId: revision.id,
    editLayerId: layer.id,
    editHistoryPosition: 0,
    presentation: project.activeView!.presentation,
  };
  const timeline = revision.timeline;
  let start = 0;
  timeline.chordEvents = Array.from({ length: count }, (_, index) => {
    const startSample = start;
    start += project.sampleRate * ((index % 2) + 1);
    return {
      id: "chord_auto_" + index,
      startSample,
      endSample: start,
      value: {
        kind: "chord" as const,
        root: index % 2 ? ("C" as const) : ("G" as const),
        quality: "major" as const,
        additions: [],
        extensions: [],
        omissions: [],
        alterations: [],
      },
      assertion: { state: "asserted" as const, evidence: [], reasonCodes: [] },
    };
  });
  project.durationSamples = start;
  for (const regions of [timeline.unmeteredRegions, timeline.sectionRegions, timeline.keyRegions])
    regions[0]!.endSample = start;
  const draft = createEditorDraft({
    project: parseProjectContract(project),
    projectRevisionId: "projectrevision_test",
    targetIds: timeline.chordEvents.map((e) => e.id),
  });
  return { project, draft };
}

it("swaps unequal chords within the original time slots on an unmetered recording", () => {
  const { project, draft } = unmeteredDraft(4);
  draft.move("chord_auto_0", "chord_auto_1", "after");
  const transaction = draft.transaction("transaction_swap");
  expect(transaction.operations).toEqual([
    {
      type: "replace_chord_sequence",
      targetEventIds: ["chord_auto_0", "chord_auto_1"],
      events: [
        expect.objectContaining({ id: "chord_auto_1", startSample: 0, endSample: 48000 }),
        expect.objectContaining({ id: "chord_auto_0", startSample: 48000, endSample: 144000 }),
      ],
    },
  ]);
  project.editLayers[0]!.transactions.push(transaction);
  project.activeView!.editHistoryPosition = 1;
  expect(
    materializeEffectiveTimeline(parseProjectContract(project)).chordEvents.map((e) => e.id),
  ).toEqual(["chord_auto_1", "chord_auto_0", "chord_auto_2", "chord_auto_3"]);
});

it("keeps disjoint reorders and a separate value edit small on a 2,000 chord recording", () => {
  const { draft } = unmeteredDraft(2000);
  draft.move("chord_auto_0", "chord_auto_1", "after");
  draft.setChord("chord_auto_780", { kind: "no_chord" });
  draft.move("chord_auto_1999", "chord_auto_1998", "before");
  const transaction = draft.transaction("transaction_reorder");
  expect(transaction.operations).toMatchObject([
    { type: "replace_chord_sequence", targetEventIds: ["chord_auto_0", "chord_auto_1"] },
    { type: "replace_chord_value", eventId: "chord_auto_780", value: { kind: "no_chord" } },
    { type: "replace_chord_sequence", targetEventIds: ["chord_auto_1998", "chord_auto_1999"] },
  ]);
  expect(Buffer.byteLength(JSON.stringify(transaction))).toBeLessThan(2048);
});

it("keeps oversized reorders editable and blocks submission until they fit", () => {
  const { draft } = unmeteredDraft(2000);
  draft.move("chord_auto_0", "chord_auto_1999", "after");
  expect(draft.store.getState().errors).toEqual([expect.stringContaining("too large")]);
  expect(() => draft.transaction("transaction_oversized")).toThrow("not ready");
  draft.move("chord_auto_0", "chord_auto_1", "after");
  expect(draft.store.getState().errors).toEqual([]);
  expect(draft.transaction("transaction_fixed").operations).toHaveLength(1);
});
