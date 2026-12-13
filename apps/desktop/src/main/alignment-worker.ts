import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, writeFile, open, opendir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

import { canonicalSerialize } from "@open-chords/domain";

import { AlignmentExecutionError } from "./alignment-failure.ts";
import type { AlignmentWorker } from "./alignment-jobs.ts";
import { inspectAlignmentRuntime } from "./alignment-runtime.ts";
import { readBoundedFile } from "./bounded-file.ts";
import { blockCpuWorkAfterIncompleteCleanup, CpuWorkCleanupFailure } from "./cpu-work.ts";
import { syncDirectory } from "./filesystem-durability.ts";
import type { LocalMediaService } from "./local-media.ts";
import type { ModelStore } from "./model-store.ts";
import {
  packagedWorkspaceFailureCode,
  preparePackagedWorkspace,
  cleanupPackagedWorkspace,
} from "./packaged-sidecar-proof-workspace.ts";
import { verifyContainmentRuntime } from "./sidecar-containment-integrity.ts";
import { createNativeContainmentLauncher } from "./sidecar-containment-launcher.ts";
import { createExecutableNativeContainmentBroker } from "./sidecar-native-broker.ts";
import {
  parseSidecarSessionRequest,
  createPromiseSidecarClient,
  type SidecarClient,
} from "./sidecar-session.ts";

type Options = {
  stateRoot: string;
  runtimeRoot: string;
  runtimeManifestHash: string;
  containmentRoot: string;
  containmentManifestHash: string;
  bridgePath?: string;
  modelStore: ModelStore;
  media: LocalMediaService;
};

export function createContainedAlignmentWorker(options: Options): AlignmentWorker {
  return async (input) => {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30 * 60 * 1000)]);
    signal.throwIfAborted();
    if (input.recipe.runtimeManifestHash !== options.runtimeManifestHash)
      throw new AlignmentExecutionError("integrity");
    if (
      !(await inspectAlignmentRuntime(options.runtimeRoot, options.runtimeManifestHash, signal))
        .available
    )
      throw new AlignmentExecutionError("integrity");
    if (process.platform !== "darwin" && process.platform !== "win32")
      throw new Error("Native Alignment runtime is unsupported");
    let containment;
    try {
      containment = verifyContainmentRuntime(
        options.containmentRoot,
        options.containmentManifestHash,
        process.platform,
        options.bridgePath,
      );
    } catch {
      throw new AlignmentExecutionError("integrity");
    }
    const source = await options.media.getAnalysisSource(input.recipe.projectId);
    if (source.canonicalAudioFingerprint !== input.recipe.canonicalAudioFingerprint)
      throw new Error("Alignment Source identity changed");
    signal.throwIfAborted();
    const packs = await options.modelStore.list(signal);
    const pack = packs.find((item) => item.id === input.recipe.packId);
    if (
      !pack?.installed ||
      canonicalSerialize(
        pack.artifacts.map(({ id, version, sha256 }) => ({ id, version, sha256 })),
      ) !== canonicalSerialize(input.recipe.artifacts)
    )
      throw new Error("Exact Alignment pack is unavailable");
    const acoustic = pack.artifacts.find((item) => item.format === "zip");
    const dictionary = pack.artifacts.find((item) => item.format === "file");
    if (!acoustic || !dictionary) throw new Error("Alignment pack is incomplete");
    await input.reportStage("staging");
    signal.throwIfAborted();
    const { prepared, marker, journal } = await prepareAlignmentWorkspace(
      options.stateRoot,
      process.platform,
      containment.helperPath,
      options.runtimeRoot,
    );
    let client: SidecarClient | undefined;
    let reaped = true;
    try {
      if (
        !(await inspectAlignmentRuntime(prepared.runtimeRoot, options.runtimeManifestHash, signal))
          .available
      )
        throw new AlignmentExecutionError("integrity");
      await mkdir(join(prepared.workspace, "temporary"), { recursive: true, mode: 0o700 });
      const dimensions = await options.media.stageAnalysisInput({
        expectedSource: source,
        signal,
        projectId: input.recipe.projectId,
        destinationPath: join(prepared.workspace, "audio.wav"),
      });
      signal.throwIfAborted();
      if (
        dimensions.durationSamples !== input.recipe.durationSamples ||
        dimensions.sampleRate !== input.recipe.sampleRate
      )
        throw new Error("Alignment audio dimensions changed");
      for (const [artifact, destination] of [
        [acoustic, "acoustic"],
        [dictionary, "dictionary.dict"],
      ] as const) {
        signal.throwIfAborted();
        const sourcePath = await options.modelStore.resolve(artifact, signal);
        if (!sourcePath) throw new Error("Exact Alignment artifact is unavailable");
        const files = artifact.files ?? [
          { path: "", bytes: artifact.bytes, sha256: artifact.sha256 },
        ];
        for (const file of files) {
          signal.throwIfAborted();
          const modelFile = join(sourcePath, file.path);
          const sourceStat = await lstat(modelFile);
          if (!sourceStat.isFile() || sourceStat.size !== file.bytes)
            throw new AlignmentExecutionError("integrity");
          const path = join(prepared.workspace, destination, file.path);
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await pipeline(
            createReadStream(modelFile),
            createWriteStream(path, { flags: "wx", mode: 0o600 }),
            { signal },
          );
          const stat = await lstat(path);
          if (
            !stat.isFile() ||
            stat.size !== file.bytes ||
            (await digestFile(path, signal)) !== file.sha256
          )
            throw new AlignmentExecutionError("integrity");
        }
      }
      const request = canonicalSerialize({
        recipe: input.recipe,
        recipeHash: input.recipeHash,
        document: { ...input.document, language: pack.language },
        audioHash: await digestFile(join(prepared.workspace, "audio.wav"), signal),
      });
      if (Buffer.byteLength(request) > 256 * 1024)
        throw new Error("Alignment input exceeds the protocol bound");
      await writeFile(join(prepared.workspace, "request.json"), request, {
        flag: "wx",
        mode: 0o600,
      });
      signal.throwIfAborted();
      const launcher = createNativeContainmentLauncher(
        createExecutableNativeContainmentBroker({
          containment,
          platform: process.platform,
          runtimeRoot: prepared.runtimeRoot,
          workspace: prepared.workspace,
          ...(prepared.windowsProfile ? { windowsProfile: prepared.windowsProfile } : {}),
          executablePath: join(
            prepared.runtimeRoot,
            `open-chords-alignment-worker${process.platform === "win32" ? ".exe" : ""}`,
          ),
          args: ["--align", prepared.workspace],
        }),
        process.platform,
      );
      client = createPromiseSidecarClient({
        launch: async (sessionRequest, launchSignal) => {
          reaped = false;
          const process = await launcher.launch(sessionRequest, launchSignal);
          try {
            await input.reportStage("aligning");
          } catch (error) {
            await process.stop("process_failure");
            reaped = true;
            throw error;
          }
          return {
            stdout: process.stdout,
            write: (frame) => process.write(frame),
            stop: async (reason) => {
              await process.stop(reason);
              reaped = true;
            },
          };
        },
      });
      const result = await client.runSession(
        parseSidecarSessionRequest({
          jobId: `alignment_${input.recipeHash.slice(7)}`,
          manifestHash: options.runtimeManifestHash,
          nonce: randomUUID(),
          requestId: randomUUID(),
          timeoutMs: 30 * 60 * 1000,
          signal,
        }),
      );
      if (
        result.artifact.path !== "alignment-result.json" ||
        result.artifact.byteSize > 2 * 1024 * 1024
      )
        throw new AlignmentExecutionError("integrity");
      const output = await readBoundedFile(
        join(prepared.workspace, result.artifact.path),
        2 * 1024 * 1024,
      );
      if (
        output.byteLength !== result.artifact.byteSize ||
        createHash("sha256").update(output).digest("hex") !== result.artifact.sha256
      )
        throw new AlignmentExecutionError("integrity");
      signal.throwIfAborted();
      try {
        return JSON.parse(output.toString("utf8")) as unknown;
      } catch {
        throw new AlignmentExecutionError("integrity");
      }
    } finally {
      // Cleanup is part of success: no result reaches publication before the domain is reaped.
      try {
        await input.reportStage("cleanup");
      } finally {
        await cleanupAlignment(client, prepared, marker, journal, reaped);
      }
    }
  };
}

/** Song recognition and both lyric engines share this recoverable workspace namespace. */
export async function prepareAlignmentWorkspace(
  stateRoot: string,
  platform: "darwin" | "win32",
  helperPath: string,
  runtimeRoot: string | null,
) {
  const journal = await journalRoot(stateRoot);
  const identifier = randomUUID();
  const marker = join(journal, identifier);
  const handle = await open(marker, "wx", 0o600);
  let preparing = false;
  try {
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(journal);
    preparing = true;
    const prepared = preparePackagedWorkspace(platform, helperPath, runtimeRoot, identifier);
    return { prepared, marker, journal };
  } catch (error) {
    await finishJournalEntry(marker, journal, () => {
      if (!preparing) return;
      // The Windows helper already attempted destruction. Only an isolated
      // setup failure confirms it succeeded. Keep the marker for all other cases.
      if (platform === "win32") {
        if (!packagedWorkspaceFailureCode(error)?.startsWith("setup_")) throw error;
      } else {
        cleanupPackagedWorkspace(platform, helperPath, identifier);
      }
    });
    throw error;
  }
}

export async function cleanupAlignment(
  client: SidecarClient | undefined,
  prepared: ReturnType<typeof preparePackagedWorkspace>,
  marker: string,
  journal: string,
  reaped: boolean,
) {
  if (!reaped) throw new CpuWorkCleanupFailure();
  try {
    await client?.dispose();
  } catch {
    throw new CpuWorkCleanupFailure();
  }
  await cleanupJournaledWorkspace({ prepared, marker, journal });
}

export async function cleanupJournaledWorkspace({
  prepared,
  marker,
  journal,
}: Awaited<ReturnType<typeof prepareAlignmentWorkspace>>) {
  await finishJournalEntry(marker, journal, () => prepared.cleanup());
}

async function finishJournalEntry(marker: string, journal: string, cleanup: () => void) {
  try {
    cleanup();
    await rm(marker);
    await syncDirectory(journal);
  } catch {
    // The song workspace can outlive the analyzer's CPU slot.
    blockCpuWorkAfterIncompleteCleanup();
    throw new CpuWorkCleanupFailure();
  }
}

async function journalRoot(stateRoot: string) {
  const root = join(stateRoot, "alignment-workspaces");
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error("Invalid Alignment workspace journal");
  return root;
}

export async function recoverAlignmentWorkspaces(
  options: Pick<
    Options,
    "stateRoot" | "containmentRoot" | "containmentManifestHash" | "bridgePath"
  >,
) {
  const root = await journalRoot(options.stateRoot);
  const entries: string[] = [];
  for await (const entry of await opendir(root)) {
    if (entries.length >= 64 || !entry.isFile())
      throw new Error("Invalid Alignment workspace journal");
    entries.push(entry.name);
  }
  if (entries.length === 0) return;
  if (entries.length > 64 || (process.platform !== "darwin" && process.platform !== "win32"))
    throw new Error("Alignment cleanup is unavailable");
  const containment = verifyContainmentRuntime(
    options.containmentRoot,
    options.containmentManifestHash,
    process.platform,
    options.bridgePath,
  );
  for (const identifier of entries) {
    cleanupPackagedWorkspace(process.platform, containment.helperPath, identifier);
    await rm(join(root, identifier));
    await syncDirectory(root);
  }
}

async function digestFile(path: string, signal: AbortSignal) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) digest.update(chunk);
  return digest.digest("hex");
}
