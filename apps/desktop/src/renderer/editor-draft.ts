import {
  MAX_DESKTOP_COMMAND_BYTES,
  DESKTOP_IPC_PROTOCOL,
  DESKTOP_IPC_VERSION,
} from "@open-chords/contracts";
import {
  canonicalSerialize,
  materializeEffectiveTimeline,
  parseProjectContract,
  type EditTransaction,
  type ProjectContract,
} from "@open-chords/domain";
import { createStore } from "zustand/vanilla";

type ChordEvent = ProjectContract["analysisRevisions"][number]["timeline"]["chordEvents"][number];
export type DraftEvent = Pick<ChordEvent, "id" | "startSample" | "endSample" | "value">;
type DraftInput = { project: ProjectContract; projectRevisionId: string; targetIds: string[] };

const draftKey = (input: DraftInput) =>
  canonicalSerialize([
    input.project.id,
    input.projectRevisionId,
    input.project.activeView?.analysisRevisionId ?? null,
    input.targetIds,
  ]);

// Include the full command envelope. Preload supplies the two ASCII message
// identifiers, whose contract bounds are 128 bytes each.
function fitsCommand(
  projectId: string,
  expectedProjectRevisionId: string,
  transaction: EditTransaction,
) {
  const command = {
    protocol: DESKTOP_IPC_PROTOCOL,
    protocolVersion: DESKTOP_IPC_VERSION,
    generationId: "x".repeat(128),
    requestId: "x".repeat(128),
    type: "project.commit_edit_transaction",
    projectId,
    expectedProjectRevisionId,
    transaction,
  };
  return new TextEncoder().encode(JSON.stringify(command)).byteLength <= MAX_DESKTOP_COMMAND_BYTES;
}
const sizeError = "This edit is too large to save. Move fewer chords at a time, then save.";

export function createEditorDraft(input: DraftInput) {
  const project = structuredClone(input.project);
  const active = project.activeView;
  if (active === null) throw new Error("An Analysis Revision is required to edit");
  const effective = materializeEffectiveTimeline(project);
  const targets = new Set(input.targetIds);
  const base = effective.chordEvents
    .filter((event) => targets.has(event.id))
    .map(({ id, startSample, endSample, value }) => ({ id, startSample, endSample, value }));
  if (base.length === 0 || base.length !== targets.size)
    throw new Error("Editor target is unavailable");
  const layer = project.editLayers.find((candidate) => candidate.id === active.editLayerId)!;
  const parentTransactionId = layer.transactions[active.editHistoryPosition - 1]?.id ?? null;
  const key = draftKey(input);
  const store = createStore<{
    dirty: boolean;
    events: DraftEvent[];
    errors: string[];
    key: string;
    stale: boolean;
    reviewedIds: string[];
  }>(() => ({
    dirty: false,
    events: structuredClone(base),
    errors: [],
    key,
    stale: false,
    reviewedIds: [],
  }));
  const positions = new Map(base.map((event, index) => [event.id, index]));
  const operationsFor = (events: DraftEvent[], reviewedIds = store.getState().reviewedIds) => {
    const operations: EditTransaction["operations"] = [];
    const reviewed = new Set(reviewedIds);
    let start = 0;
    let lastRequired = 0;
    for (const [index, event] of events.entries()) {
      // A sequence may end only once the same identities and outer times
      // occupy the span. Independent moves therefore stay independent edits.
      lastRequired = Math.max(lastRequired, positions.get(event.id)!);
      if (
        index + 1 < events.length &&
        (index < lastRequired || event.endSample !== base[index]!.endSample)
      )
        continue;
      if (
        start !== index ||
        event.startSample !== base[index]!.startSample ||
        event.endSample !== base[index]!.endSample
      ) {
        const span = events.slice(start, index + 1);
        operations.push({
          type: "replace_chord_sequence",
          targetEventIds: base.slice(start, index + 1).map((item) => item.id),
          events: structuredClone(span),
        });
        // A stationary, unchanged event inside a moved span keeps its original
        // evidence unless the user explicitly reviewed it.
        for (const entry of span) {
          if (reviewed.has(entry.id))
            operations.push({
              type: "replace_chord_value",
              eventId: entry.id,
              value: structuredClone(entry.value),
            });
        }
      } else if (
        reviewed.has(event.id) ||
        canonicalSerialize(event.value) !== canonicalSerialize(base[index]!.value)
      ) {
        operations.push({
          type: "replace_chord_value",
          eventId: event.id,
          value: structuredClone(event.value),
        });
      }
      start = index + 1;
    }
    return operations;
  };
  const grid = new Set(
    effective.chordEvents.flatMap(({ startSample, endSample }) => [startSample, endSample]),
  );
  for (const bar of effective.bars) {
    const boundaries = [...bar.beats.map(({ atSample }) => atSample), bar.endSample];
    for (let index = 0; index < boundaries.length - 1; index += 1) {
      for (let subdivision = 0; subdivision <= 4; subdivision += 1)
        grid.add(
          Math.round(
            boundaries[index]! + ((boundaries[index + 1]! - boundaries[index]!) * subdivision) / 4,
          ),
        );
    }
  }
  const update = (events: DraftEvent[], reviewedIds = store.getState().reviewedIds) => {
    const operations = operationsFor(events, reviewedIds);
    const dirty = operations.length > 0;
    const errors: string[] = [];
    if (events.some(({ startSample, endSample }) => !grid.has(startSample) || !grid.has(endSample)))
      errors.push("New boundaries must snap to a quarter-beat subdivision.");
    const transaction = { id: "transaction_" + "0".repeat(32), parentTransactionId, operations };
    if (dirty && !fitsCommand(project.id, input.projectRevisionId, transaction))
      errors.push(sizeError);
    else if (dirty) {
      try {
        const candidate = structuredClone(project);
        const candidateLayer = candidate.editLayers.find(
          (entry) => entry.id === active.editLayerId,
        )!;
        let suffix = candidateLayer.transactions.length;
        while (
          candidate.editLayers.some((entry) =>
            entry.transactions.some(({ id }) => id === `transaction_draft_validation_${suffix}`),
          )
        )
          suffix += 1;
        const id = `transaction_draft_validation_${suffix}`;
        candidateLayer.transactions.push({
          id,
          parentTransactionId,
          operations,
        });
        candidate.activeView!.editHistoryPosition = candidateLayer.transactions.length;
        parseProjectContract(candidate);
      } catch {
        errors.push("Durations must be positive and fill the saved span without gaps or overlap.");
      }
    }
    store.setState({ events, dirty, errors, reviewedIds });
  };
  const reflow = (events: DraftEvent[]) => {
    let startSample = base[0]!.startSample;
    return events.map((event) => {
      const duration = event.endSample - event.startSample;
      const next = { ...event, startSample, endSample: startSample + duration };
      startSample = next.endSample;
      return next;
    });
  };
  return {
    store,
    reconcile(next: DraftInput) {
      if (draftKey(next) !== key) store.setState({ stale: true });
    },
    durationOptions(eventId: string) {
      const event = store.getState().events.find(({ id }) => id === eventId);
      const bar = effective.bars.find(
        (entry) =>
          event !== undefined &&
          event.startSample >= entry.startSample &&
          event.startSample < entry.endSample,
      );
      if (event === undefined || bar === undefined) return [];
      const boundaries = [...bar.beats.map(({ atSample }) => atSample), bar.endSample];
      const beatIndex = Math.max(
        0,
        boundaries.findIndex((sample) => sample > event.startSample) - 1,
      );
      const beatDuration = boundaries[beatIndex + 1]! - boundaries[beatIndex]!;
      return [0.25, 0.5, 1, 2, 3, 4]
        .map((beats) => ({
          label: `${beats} ${beats === 1 ? "beat" : "beats"}`,
          samples: Math.max(1, Math.round(beatDuration * beats)),
        }))
        .concat([{ label: "Whole bar", samples: bar.endSample - bar.startSample }]);
    },
    isAbstained(eventId: string) {
      return (
        effective.chordEvents.find(({ id }) => id === eventId)?.assertion.state === "abstained"
      );
    },
    needsReview(eventId: string) {
      return (
        effective.chordEvents.find(({ id }) => id === eventId)?.assertion.state === "low_confidence"
      );
    },
    markReviewed(eventId: string) {
      const state = store.getState();
      if (!state.events.some(({ id }) => id === eventId))
        throw new Error("Review target is unavailable");
      update(state.events, [...new Set([...state.reviewedIds, eventId])]);
    },
    setChord(eventId: string, value: DraftEvent["value"]) {
      const reviewedIds = new Set(store.getState().reviewedIds);
      if (effective.chordEvents.find(({ id }) => id === eventId)?.assertion.state !== "asserted")
        reviewedIds.add(eventId);
      update(
        store
          .getState()
          .events.map((event) =>
            event.id === eventId ? { ...event, value: structuredClone(value) } : event,
          ),
        [...reviewedIds],
      );
    },
    setDuration(eventId: string, durationSamples: number) {
      update(
        reflow(
          store
            .getState()
            .events.map((event) =>
              event.id === eventId
                ? { ...event, endSample: event.startSample + durationSamples }
                : event,
            ),
        ),
      );
    },
    move(eventId: string, targetId: string, side: "before" | "after") {
      if (eventId === targetId) return;
      const events = [...store.getState().events];
      const source = events.find((event) => event.id === eventId);
      if (source === undefined || !events.some((event) => event.id === targetId))
        throw new Error("Reorder target is unavailable");
      const remaining = events.filter((event) => event.id !== eventId);
      remaining.splice(
        remaining.findIndex((event) => event.id === targetId) + (side === "after" ? 1 : 0),
        0,
        source,
      );
      // There is no beat grid on unmetered recordings. Moving a chord there
      // exchanges the contents of existing slots, preserving all boundaries.
      const first = Math.min(events.indexOf(source), remaining.indexOf(source));
      const last = Math.max(events.indexOf(source), remaining.indexOf(source));
      const unmetered = effective.unmeteredRegions.some(
        (region) =>
          region.startSample <= events[first]!.startSample &&
          events[last]!.endSample <= region.endSample,
      );
      update(
        unmetered
          ? remaining.map((event, index) => ({
              ...event,
              startSample: events[index]!.startSample,
              endSample: events[index]!.endSample,
            }))
          : reflow(remaining),
      );
    },
    reset() {
      store.setState({ events: structuredClone(base), dirty: false, errors: [], reviewedIds: [] });
    },
    transaction(id: string): EditTransaction {
      if (store.getState().stale || !store.getState().dirty || store.getState().errors.length > 0)
        throw new Error("Draft is not ready to save");
      const transaction = {
        id,
        parentTransactionId,
        operations: operationsFor(store.getState().events),
      };
      if (!fitsCommand(project.id, input.projectRevisionId, transaction)) throw Error(sizeError);
      return transaction;
    },
  };
}
