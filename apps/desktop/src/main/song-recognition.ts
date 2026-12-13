import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

import { AnalysisRecipeSchema, canonicalSerialize } from "@open-chords/domain";

import type { AcquisitionRuntimeOptions } from "./acquisition-runtime.ts";
import { cleanupJournaledWorkspace, prepareAlignmentWorkspace } from "./alignment-worker.ts";
import { createSidecarContainedAnalyzer, LocalAnalysisService } from "./local-analysis.ts";
import type { LocalMediaService } from "./local-media.ts";
import type { ProjectLibrary } from "./project-library.ts";
import { verifyContainmentRuntime } from "./sidecar-containment-integrity.ts";
import { createNativeContainmentLauncher } from "./sidecar-containment-launcher.ts";
import { createExecutableNativeContainmentBroker } from "./sidecar-native-broker.ts";
import { verifyPackagedSidecarRuntime } from "./sidecar-runtime-integrity.ts";
import { createPromiseSidecarClient } from "./sidecar-session.ts";

type SongOptions = {
  library: ProjectLibrary;
  runtime: AcquisitionRuntimeOptions;
  stateRoot: string;
  signal: AbortSignal;
};

function songRecipe(runtimeHash: string) {
  const settings = { analysisWindowSamples: 96000, hopLength: 1024, nFft: 8192 };
  return AnalysisRecipeSchema.parse({
    capabilities: ["rhythm", "meter", "key", "chords", "sections"],
    components: [{ id: "open-chords-cpu-dsp", version: "1.0.0", hash: "sha256:" + runtimeHash }],
    numericalBackend: { id: "numpy", version: "2.5.2", hash: "sha256:" + runtimeHash },
    pipeline: [
      "preflight",
      "canonical_decode",
      "shared_features",
      "rhythm",
      "harmony",
      "sections",
      "assemble",
      "main_validation",
      "publish",
    ],
    profile: {
      id: "fast",
      name: "fast",
      version: "1.0.0",
      hash: "sha256:" + createHash("sha256").update(canonicalSerialize(settings)).digest("hex"),
    },
    seeds: { decoder: 0 },
    settings,
  });
}

// One library is opened per desktop session. Serialize access to per-project
// stores and share the security breaker across every song using this runtime.
type RecognitionSession = { id: string; blocked: boolean; tail: Promise<void> };
const sessions = new WeakMap<ProjectLibrary, RecognitionSession>();

export async function recognizeChords(
  options: SongOptions,
  projectId: string,
  media: LocalMediaService,
  review?: (revisionId: string) => Promise<void>,
) {
  options.signal.throwIfAborted();
  const session = sessions.get(options.library) ?? {
    id: randomUUID(),
    blocked: false,
    tail: Promise.resolve(),
  };
  sessions.set(options.library, session);
  const request = session.tail.then(() => {
    options.signal.throwIfAborted();
    if (session.blocked) return false;
    return recognizeInSession(session, options, projectId, media, review);
  });
  session.tail = request.then(
    () => undefined,
    () => undefined,
  );
  return request;
}

async function recognizeInSession(
  session: RecognitionSession,
  options: SongOptions,
  projectId: string,
  media: LocalMediaService,
  review?: (revisionId: string) => Promise<void>,
) {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "win32") throw new Error("Unsupported platform");
  const runtime = options.runtime;
  function verify<T>(inspect: () => T) {
    try {
      return inspect();
    } catch (error) {
      session.blocked = true;
      throw error;
    }
  }
  const containment = verify(() =>
    verifyContainmentRuntime(
      runtime.containmentRoot,
      runtime.containmentManifestHash,
      platform,
      runtime.bridgePath,
    ),
  );
  verify(() => verifyPackagedSidecarRuntime(runtime.runtimeRoot, runtime.runtimeManifestHash));
  options.signal.throwIfAborted();
  const allocation = await prepareAlignmentWorkspace(
    options.stateRoot,
    platform,
    containment.helperPath,
    runtime.runtimeRoot,
  );
  let analysis: LocalAnalysisService | undefined;
  try {
    const { prepared } = allocation;
    const installed = verify(() =>
      verifyPackagedSidecarRuntime(prepared.runtimeRoot, runtime.runtimeManifestHash),
    );
    analysis = await LocalAnalysisService.open({
      runtimeSessionId: session.id,
      library: options.library,
      media,
      stateRoot: join(options.stateRoot, "song-analysis", projectId),
      workspaceRoot: join(prepared.workspace, "attempts"),
      analyzer: createSidecarContainedAnalyzer({
        runtimeManifestHash: runtime.runtimeManifestHash,
        clientForWorkspace: (workspace) =>
          createPromiseSidecarClient(
            createNativeContainmentLauncher(
              createExecutableNativeContainmentBroker({
                args: [],
                containment,
                executablePath: installed.executablePath,
                platform,
                runtimeRoot: installed.runtimeRoot,
                workspace,
                ...(prepared.windowsProfile ? { windowsProfile: prepared.windowsProfile } : {}),
              }),
              platform,
            ),
          ),
      }),
    });
    const result = await analysis.analyzeProject({
      projectId,
      signal: options.signal,
      recipe: songRecipe(runtime.runtimeManifestHash),
    });
    if (result.job.state === "succeeded" && result.job.publishedAnalysisRevisionId)
      await review?.(result.job.publishedAnalysisRevisionId);
    return result.job.state === "succeeded";
  } finally {
    if (analysis?.circuitOpen || analysis?.cleanupPending) session.blocked = true;
    if (!analysis?.cleanupPending) await cleanupJournaledWorkspace(allocation);
  }
}
