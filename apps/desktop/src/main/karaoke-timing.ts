import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, copyFile, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { KaraokeTimingSchema, type KaraokeTiming } from "@open-chords/contracts";
import {
  alignmentLanguage,
  detectAttacks,
  mergeWordTiming,
  previewLine,
  type ProjectContract,
} from "@open-chords/domain";
import { z } from "zod";

import { readBoundedFile } from "./bounded-file.ts";
import { withCpuWork } from "./cpu-work.ts";
import type { LocalMediaService } from "./local-media.ts";
import { preparePackagedWorkspace } from "./packaged-sidecar-proof-workspace.ts";
import { verifyContainmentRuntime } from "./sidecar-containment-integrity.ts";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const lane = z.array(z.array(z.number().nonnegative().nullable()).max(16000)).max(1000);
const evidence = z.strictObject({ w: lane, k: lane, vw: lane, vk: lane });
type Evidence = z.infer<typeof evidence>;
type Stage = Exclude<KaraokeTiming["state"], "ready">;
const version = "karaoke-v1";
const legacy = join(homedir(), ".local/share/open-chords", version);
const script = join(legacy, "align.py");
const expected = "15ed764bcb12cc3549b3f81e5615790fb3f63a54e053d08ff11e4461731b0476";
const profile = `(version 1)
(allow default)
(deny network*)
(deny file-read* file-write* (subpath (param "HOME_DIR")))
(deny file-write*)
(allow file-read* (subpath (param "ROOT")) (subpath (param "PYTHON")) (subpath (param "WORK")))
(allow file-write* (subpath (param "WORK")) (literal "/dev/null"))`;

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
  const lines = doc.lines.map((l) => {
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
  return { ...input, key };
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
  root: string,
  containment: Containment | undefined,
  work: string,
  signal: AbortSignal,
  progress: (stage: Stage) => void,
) {
  if (process.platform === "win32") {
    if (!containment) throw Error("Missing AppContainer launcher");
    const { helperPath } = verifyContainmentRuntime(containment.root, containment.hash, "win32");
    const empty = join(work, "empty");
    await mkdir(empty);
    const prepared = preparePackagedWorkspace("win32", helperPath, empty);
    try {
      const { runtimeRoot, workspace, windowsProfile } = prepared;
      await cp(root, runtimeRoot, {
        recursive: true,
        filter: () => {
          signal.throwIfAborted();
          return true;
        },
      });
      for (const file of ["audio.wav", "request.json"])
        await copyFile(join(work, file), join(workspace, file));
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          helperPath,
          [
            "--profile=" + windowsProfile,
            "--workspace=" + workspace,
            "--runtime-root=" + runtimeRoot,
            "--",
            join(runtimeRoot, "py", "python.exe"),
          ],
          {
            cwd: workspace,
            env: {},
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe", "pipe"],
            timeout: 1200000,
            killSignal: "SIGKILL",
          },
        );
        child.stderr.resume();
        child.stdio[3]?.on("data", () => undefined);
        const stop = () => child.kill("SIGKILL");
        signal.addEventListener("abort", stop, { once: true });
        createInterface({ input: child.stdout }).on("line", (line) => {
          if (line === "stage:voice") progress("voice");
          if (line === "stage:music") progress("music");
          if (line === "stage:echora") progress("echora");
        });
        child.once("error", reject);
        child.once("close", (code) => {
          signal.removeEventListener("abort", stop);
          if (code === 0) resolve();
          else reject(Error("Karaoke engine stopped"));
        });
      });
      for (const file of ["prior.bin", "result.json"])
        await copyFile(join(workspace, file), join(work, file));
    } finally {
      prepared.cleanup();
    }
    return;
  }
  const python = join(root, root === legacy ? "v/bin/python" : "py/bin/python3.12");
  const pythonRoot = dirname(dirname(await realpath(python)));
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "/usr/bin/sandbox-exec",
      [
        "-D",
        "HOME_DIR=" + homedir(),
        "-D",
        "ROOT=" + root,
        "-D",
        "PYTHON=" + pythonRoot,
        "-D",
        "WORK=" + work,
        "-p",
        profile,
        python,
        "-IBu",
        join(root, "align.py"),
      ],
      {
        cwd: work,
        env: {
          HOME: work,
          TMPDIR: work,
          PATH: "/usr/bin:/bin",
          LANG: "en_US.UTF-8",
          OMP_NUM_THREADS: "4",
          OPENBLAS_NUM_THREADS: "2",
        },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1200000,
        killSignal: "SIGKILL",
      },
    );
    const stop = () => child.kill("SIGKILL");
    signal.addEventListener("abort", stop, { once: true });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line === "stage:voice") progress("voice");
      if (line === "stage:music") progress("music");
      if (line === "stage:echora") progress("echora");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (code === 0) resolve();
      else reject(new Error("Karaoke engine stopped"));
    });
  });
}

export async function readEngineResult(work: string, input: Input, signal: AbortSignal) {
  const output = JSON.parse(
    (await readBoundedFile(join(work, "result.json"), 2_000_000)).toString(),
  );
  const buffer = await readBoundedFile(
    join(work, "prior.bin"),
    Math.ceil((input.duration / input.rate) * 12000) * 4 + 4,
  );
  const attacks = await detectAttacks(
    new Float32Array(buffer.buffer, buffer.byteOffset, buffer.length / 4),
    signal,
  );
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
  return correctTiming(input, output, prior);
}

export function createKaraokeTiming(
  stateRoot: string,
  media: Pick<LocalMediaService, "stageAnalysisInput">,
  fusion?: import("./fusion-store.ts").FusionStore,
  containment?: Containment,
) {
  const directory = join(stateRoot, "karaoke-timing");
  const jobs = new Map<
    string,
    { stage: Stage; controller: AbortController; task: Promise<void> }
  >();
  return {
    async load(input: Input, projectId: string, retry: boolean): Promise<KaraokeTiming> {
      const running = jobs.get(input.key);
      if (running && !(retry && running.stage === "failed")) return { state: running.stage };
      try {
        const cached = JSON.parse(
          (await readBoundedFile(join(directory, input.key + ".json"), 512000)).toString(),
        );
        const result = KaraokeTimingSchema.parse({ state: "ready", times: cached });
        if (result.state === "ready") validateTimes(input, result.times);
        return result;
      } catch {
        /* A stale or incomplete cache is never displayed. */
      }
      if (
        fusion
          ? fusion.info.state !== "ready"
          : process.platform !== "darwin" ||
            digest(await readBoundedFile(script, 64000).catch(() => Buffer.alloc(0))) !== expected
      )
        return { state: "unavailable" };
      const existing = jobs.get(input.key);
      if (existing && existing !== running) return { state: existing.stage };
      const controller = new AbortController();
      const job = { stage: "queued" as Stage, controller, task: Promise.resolve() };
      jobs.set(input.key, job);
      job.task = withCpuWork(controller.signal, async () => {
        const work = await realpath(await mkdtemp(join(tmpdir(), "oc-vocals-")));
        try {
          const audio = await media.stageAnalysisInput({
            projectId,
            destinationPath: join(work, "audio.wav"),
          });
          if (audio.durationSamples !== input.duration || audio.sampleRate !== input.rate)
            throw new Error("Audio changed");
          await writeFile(
            join(work, "request.json"),
            JSON.stringify({ language: input.language, rows: input.lines.map((l) => l.words) }),
            { mode: 0o600 },
          );
          const lease = fusion?.acquire();
          if (fusion && !lease) throw Error("Model pack unavailable");
          try {
            await runEngine(
              lease?.root ?? legacy,
              containment,
              work,
              controller.signal,
              (stage) => {
                job.stage = stage;
              },
            );
          } finally {
            lease?.release();
          }
          const times = await readEngineResult(work, input, controller.signal);
          controller.signal.throwIfAborted();
          await saveTiming(directory, input, times);
        } finally {
          await rm(work, { recursive: true, force: true });
        }
      }).then(
        () => {
          jobs.delete(input.key);
          return undefined;
        },
        () => {
          if (controller.signal.aborted) jobs.delete(input.key);
          else job.stage = "failed";
        },
      );
      return { state: job.stage };
    },
    async interrupt() {
      for (const job of jobs.values()) job.controller.abort();
      await Promise.all([...jobs.values()].map((job) => job.task));
    },
  };
}
