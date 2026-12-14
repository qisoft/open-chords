import { ProjectEventSchema, type ProjectEvent } from "@open-chords/contracts";

const MAX_GAP_RECOVERY_REFRESHES = 2;

export type EventSnapshot = {
  eventSequence: number;
};

export type ProjectStreamUpdate<TSnapshot extends EventSnapshot> =
  | { event: ProjectEvent; kind: "event" }
  | { kind: "ignored" }
  | { kind: "snapshot"; snapshot: TSnapshot };

export class ProjectEventStream<TSnapshot extends EventSnapshot> {
  readonly #epochs = new Map<string, number>();
  readonly #lastSequences = new Map<string, number>();
  readonly #recoveries = new Map<
    string,
    {
      promise: Promise<{ advancedSequence: boolean; snapshot: TSnapshot }>;
      snapshotDelivered: boolean;
    }
  >();
  readonly #refresh: (projectId: string) => Promise<TSnapshot>;

  constructor(refresh: (projectId: string) => Promise<TSnapshot>) {
    this.#refresh = refresh;
  }

  epoch(projectId: string) {
    return this.#epochs.get(projectId) ?? 0;
  }

  forget(projectId: string) {
    this.#epochs.set(projectId, this.epoch(projectId) + 1);
    this.#lastSequences.delete(projectId);
    this.#recoveries.delete(projectId);
  }

  synchronize(projectId: string, eventSequence: number): void {
    if (!Number.isSafeInteger(eventSequence) || eventSequence < 0) {
      throw new Error("Project event sequence must be a non-negative safe integer");
    }
    const currentSequence = this.#lastSequences.get(projectId) ?? 0;
    if (eventSequence > currentSequence) this.#lastSequences.set(projectId, eventSequence);
  }

  async accept(rawEvent: unknown): Promise<ProjectStreamUpdate<TSnapshot>> {
    const event = ProjectEventSchema.parse(rawEvent);
    const epoch = this.epoch(event.projectId);
    while (true) {
      const lastSequence = this.#lastSequences.get(event.projectId) ?? 0;
      if (event.sequence <= lastSequence) return { kind: "ignored" };
      if (event.sequence === lastSequence + 1) {
        this.#lastSequences.set(event.projectId, event.sequence);
        return { event, kind: "event" };
      }

      let recovery = this.#recoveries.get(event.projectId);
      if (recovery === undefined) {
        const promise = this.#recoverGap(event.projectId, event.sequence, epoch);
        recovery = { promise, snapshotDelivered: false };
        this.#recoveries.set(event.projectId, recovery);
        const cleanup = () => {
          if (this.#recoveries.get(event.projectId) === recovery) {
            this.#recoveries.delete(event.projectId);
          }
        };
        void promise.then(cleanup, cleanup);
      }

      const result = await recovery.promise;
      if (epoch !== this.epoch(event.projectId)) return { kind: "ignored" };
      if (result.advancedSequence && !recovery.snapshotDelivered) {
        recovery.snapshotDelivered = true;
        return { kind: "snapshot", snapshot: result.snapshot };
      }
    }
  }

  async #recoverGap(
    projectId: string,
    targetSequence: number,
    epoch: number,
  ): Promise<{ advancedSequence: boolean; snapshot: TSnapshot }> {
    let advancedSequence = false;
    let snapshot: TSnapshot | undefined;

    for (let attempt = 0; attempt < MAX_GAP_RECOVERY_REFRESHES; attempt += 1) {
      const sequenceBeforeRefresh = this.#lastSequences.get(projectId) ?? 0;
      snapshot = await this.#refresh(projectId);
      if (epoch !== this.epoch(projectId)) return { advancedSequence: false, snapshot };
      if (snapshot.eventSequence > sequenceBeforeRefresh) {
        this.synchronize(projectId, snapshot.eventSequence);
        advancedSequence = true;
      }
      const currentSequence = this.#lastSequences.get(projectId) ?? 0;
      if (currentSequence >= targetSequence) return { advancedSequence, snapshot };
      if (currentSequence <= sequenceBeforeRefresh) break;
    }

    throw new Error("Project snapshot recovery did not close the event gap");
  }
}
