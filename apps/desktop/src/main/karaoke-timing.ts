import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { KaraokeTimingSchema, type KaraokeTiming } from "@open-chords/contracts";
import {
  alignmentLanguage,
  detectAttacks,
  mergeWordTiming,
  previewLine,
  isLyricAnnotation,
  type ProjectContract,
} from "@open-chords/domain";
import { z } from "zod";

import { cleanupAlignment, prepareAlignmentWorkspace } from "./alignment-worker.ts";
import { readBoundedFile } from "./bounded-file.ts";
import { withCpuWork } from "./cpu-work.ts";
import type { FusionStore } from "./fusion-store.ts";
import type { LocalMediaService } from "./local-media.ts";
import { verifyContainmentRuntime } from "./sidecar-containment-integrity.ts";
import { createNativeContainmentLauncher } from "./sidecar-containment-launcher.ts";
import { createExecutableNativeContainmentBroker } from "./sidecar-native-broker.ts";
import {
  createPromiseSidecarClient,
  parseSidecarSessionRequest,
  SidecarSessionError,
  type SidecarSessionResult,
  type SidecarClient,
} from "./sidecar-session.ts";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const lane = z.array(z.array(z.number().nonnegative().nullable()).max(16000)).max(1000);
const evidence = z.strictObject({ w: lane, k: lane, vw: lane, vk: lane });
type Evidence = z.infer<typeof evidence>;
type Stage = Exclude<KaraokeTiming["state"], "ready">;
const version = "karaoke-v1";
export function karaokeInput(project: ProjectContract, fingerprint: string, offset: number) {
  const active = project.activeView;
  const doc = project.lyricsDocuments.find((d) => d.id === active?.lyricsDocumentId);
  const alignment = project.lyricsAlignments.find((a) => a.id === active?.lyricsAlignmentId);
  if (
    !doc ||
    doc.suppliedTimingKind !== "line" ||
    !alignment ||
    alignment.provenance ||
    doc.tokens.length > 16000 ||
    doc.lines.length > 1000 ||
    project.durationSamples > 600 * project.sampleRate
  )
    return null;
  const language = alignmentLanguage(doc);
  if (language !== "ru" && language !== "en") return null;
  const tokens = Map.groupBy(doc.tokens, (t) => t.lineId);
  const byId = new Map(alignment.lineOccurrences.map((l) => [l.lineId, l.timing]));
  let row = 0;
  const rows = doc.lines.map((line) =>
    isLyricAnnotation(doc.text.slice(line.startOffset, line.endOffset)) ? null : row++,
  );
  const lines = doc.lines
    .filter((_, i) => rows[i] !== null)
    .map((l) => {
      const time = byId.get(l.id);
      if (time?.state !== "matched" || !tokens.has(l.id)) return null;
      return {
        startSample: time.startSample,
        endSample: time.endSample,
        words: tokens.get(l.id)!.map((t) => t.text),
      };
    });
  if (lines.some((l) => !l) || !lines.length) return null;
  const input = {
    language,
    rate: project.sampleRate,
    duration: project.durationSamples,
    lines: lines.filter((l) => l !== null),
  };
  const key = digest(JSON.stringify([version, fingerprint, offset, input]));
  return { ...input, key, rows };
}
type Input = NonNullable<ReturnType<typeof karaokeInput>>;

// Each row contains all word starts followed by the exclusive end of the line.
export function correctTiming(input: Input, raw: Evidence, prior: number[][]) {
  const { rate, duration, lines } = input;
  const data = evidence.parse(raw);
  if (Object.values(data).some((track) => track.length !== lines.length))
    throw new Error("Missing alignment lines");
  const { result } = mergeWordTiming(
    lines.map((line, i) => ({
      s: line.startSample / rate,
      e: line.endSample / rate,
      base: prior[i]!,
      w: data.w[i]!,
      k: data.k[i]!,
      vw: data.vw[i]!,
      vk: data.vk[i]!,
    })),
  );
  const times = result.map((row, i) => {
    const starts = row.map((word) => Math.round(word.time * rate));
    const next = result[i + 1]?.[0]?.time;
    const last = starts.at(-1)!;
    // Do not sustain a highlight through an instrumental break.
    const end = Math.min(
      duration,
      next === undefined ? duration : Math.round(next * rate),
      Math.max(
        last + Math.round(0.4 * rate),
        Math.min(
          last + 2 * rate,
          lines[i]!.endSample + Math.round(rate * (row[0]!.time - lines[i]!.startSample / rate)),
        ),
      ),
    );
    return [...starts, end];
  });
  return validateTimes(input, times);
}
function validateTimes(input: Input, times: number[][]) {
  let previous = 0;
  if (times.length !== input.lines.length) throw new Error("Wrong timing count");
  for (const [i, row] of times.entries()) {
    if (
      row.length !== input.lines[i]!.words.length + 1 ||
      row[0]! < previous ||
      row.at(-1)! > input.duration ||
      row.some((t, j) => !Number.isSafeInteger(t) || (j > 0 && t <= row[j - 1]!))
    )
      throw new Error("Invalid word intervals");
    previous = row.at(-1)!;
  }
  return times;
}
export async function saveTiming(directory: string, input: Input, times: number[][]) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, input.key + ".json");
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(validateTimes(input, times)), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

type Containment = { root: string; hash: string };
async function runEngine(
  stateRoot: string,
  media: Pick<LocalMediaService, "stageAnalysisInput">,
  input: Input,
  projectId: string,
  fusion: FusionStore,
  containment: Containment,
  signal: AbortSignal,
  onProgress: (stage: Stage) => void,
) {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "win32") throw Error("Unsupported platform");
  const verified = verifyContainmentRuntime(
    containment.root,
    containment.hash,
    platform,
    platform === "darwin"
      ? join(containment.root, "../../MacOS/open-chords-containment-bridge")
      : undefined,
  );
  const { prepared, marker, journal } = await prepareAlignmentWorkspace(
    stateRoot,
    platform,
    verified.helperPath,
    platform === "darwin" ? fusion.embeddedRuntime : null,
  );
  let client: SidecarClient | undefined;
  let reaped = true;
  try {
    const { workspace, runtimeRoot, windowsProfile } = prepared;
    signal.throwIfAborted();
    const audio = await media.stageAnalysisInput({
      signal,
      projectId,
      destinationPath: join(workspace, "audio.wav"),
    });
    signal.throwIfAborted();
    if (audio.durationSamples !== input.duration || audio.sampleRate !== input.rate)
      throw new Error("Audio changed");
    const request = JSON.stringify({
      language: input.language,
      rows: input.lines.map((l) => l.words),
    });
    if (Buffer.byteLength(request) > 1024 * 1024) throw Error("Oversized karaoke request");
    await writeFile(join(workspace, "request.json"), request, { flag: "wx", mode: 0o600 });
    signal.throwIfAborted();
    const lease = fusion.acquire();
    if (!lease) throw Error("Model pack unavailable");
    try {
      await lease.stageInputs(runtimeRoot, workspace, signal);
      signal.throwIfAborted();
      client = createPromiseSidecarClient(
        createNativeContainmentLauncher(
          createExecutableNativeContainmentBroker({
            containment: verified,
            platform,
            runtimeRoot,
            workspace,
            ...(windowsProfile ? { windowsProfile } : {}),
            executablePath: join(
              runtimeRoot,
              platform === "win32" ? "py/python.exe" : "py/bin/python3.12",
            ),
            args: platform === "win32" ? [] : ["-IBu", join(runtimeRoot, "entry.py")],
          }),
          platform,
        ),
      );
      const result = await client.runSession(
        parseSidecarSessionRequest({
          jobId: "karaoke_" + input.key,
          manifestHash: fusion.build.sha,
          nonce: randomUUID(),
          requestId: randomUUID(),
          timeoutMs: 1200000,
          signal,
          onProgress,
        }),
      );
      signal.throwIfAborted();
      return await readEngineResult(workspace, input, signal, result.artifact);
    } finally {
      lease.release();
    }
  } catch (error) {
    if (error instanceof SidecarSessionError && error.code === "cleanup_failure") reaped = false;
    throw error;
  } finally {
    await cleanupAlignment(client, prepared, marker, journal, reaped);
  }
}

export async function readEngineResult(
  work: string,
  input: Input,
  signal: AbortSignal,
  artifact: SidecarSessionResult["artifact"],
) {
  if (artifact.path !== "alignment-result.json" || artifact.byteSize > 2 * 1024 * 1024)
    throw Error("Invalid karaoke artifact");
  const output = await readBoundedFile(join(work, artifact.path), artifact.byteSize);
  if (output.length !== artifact.byteSize || digest(output) !== artifact.sha256)
    throw Error("Invalid karaoke output");
  const { prior: priorHash, ...raw } = evidence
    .extend({ prior: z.string().regex(/^[a-f0-9]{64}$/) })
    .parse(JSON.parse(output.toString("utf8")));
  const length = Math.ceil((input.duration * 12000) / input.rate) * 4;
  const buffer = await readBoundedFile(join(work, "prior.bin"), length);
  if (buffer.length !== length || digest(buffer) !== priorHash)
    throw Error("Invalid karaoke prior");
  const samples = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.length / 4);
  if (!samples.every(Number.isFinite)) throw Error("Invalid karaoke samples");
  const attacks = await detectAttacks(samples, signal);
  const prior = input.lines.map((line) => {
    const tokens = line.words.map(() => ({
      startSample: null as number | null,
      endSample: null as number | null,
    }));
    const projected = previewLine(
      { ...line, tokens, previewEligible: true },
      attacks,
      input.rate,
      0,
    );
    return projected.tokens.map((token) =>
      token.startSample === null ? NaN : token.startSample / input.rate,
    );
  });
  return correctTiming(input, raw, prior);
}

export function createKaraokeTiming(
  stateRoot: string,
  media: Pick<LocalMediaService, "stageAnalysisInput">,
  fusion?: FusionStore,
  containment?: Containment,
) {
  const directory = join(stateRoot, "karaoke-timing");
  let generation = 0;
  const jobs = new Map<
    string,
    { stage: Stage; controller: AbortController; task: Promise<void> }
  >();
  return {
    async load(input: Input, projectId: string, retry: boolean): Promise<KaraokeTiming> {
      const requested = generation;
      const running = jobs.get(input.key);
      if (running && !(retry && running.stage === "failed")) return { state: running.stage };
      try {
        const cached = JSON.parse(
          (await readBoundedFile(join(directory, input.key + ".json"), 512000)).toString(),
        );
        const result = KaraokeTimingSchema.parse({ state: "ready", times: cached });
        if (result.state === "ready") {
          const times = validateTimes(input, result.times);
          return {
            state: "ready",
            times: input.rows.map((index) => (index === null ? [] : times[index]!)),
          };
        }
        return result;
      } catch {
        /* A stale or incomplete cache is never displayed. */
      }
      if (
        requested !== generation ||
        !containment ||
        !fusion ||
        fusion.info.state !== "ready" ||
        (process.platform !== "darwin" && process.platform !== "win32")
      )
        return { state: "unavailable" };
      const existing = jobs.get(input.key);
      if (existing && existing !== running) return { state: existing.stage };
      const controller = new AbortController();
      const job = { stage: "queued" as Stage, controller, task: Promise.resolve() };
      jobs.set(input.key, job);
      job.task = withCpuWork(controller.signal, async () => {
        const times = await runEngine(
          stateRoot,
          media,
          input,
          projectId,
          fusion,
          containment,
          controller.signal,
          (stage) => {
            job.stage = stage;
          },
        );
        controller.signal.throwIfAborted();
        await saveTiming(directory, input, times);
      }).then(
        () => {
          jobs.delete(input.key);
          return undefined;
        },
        () => {
          // An interrupted attempt also needs an explicit retry after resume.
          job.stage = "failed";
        },
      );
      return { state: job.stage };
    },
    async interrupt() {
      generation++;
      for (const job of jobs.values()) job.controller.abort();
      await Promise.all([...jobs.values()].map((job) => job.task));
    },
  };
}
