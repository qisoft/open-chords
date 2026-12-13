import { createHash } from "node:crypto";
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

export async function recognizeChords(
  options: Pick<SongOptions, "runtime" | "library" | "stateRoot" | "signal">,
  projectId: string,
  media: LocalMediaService,
  review?: (revisionId: string) => Promise<void>,
) {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "win32") throw new Error("Unsupported platform");
  const runtime = options.runtime;
  const containment = verifyContainmentRuntime(
    runtime.containmentRoot,
    runtime.containmentManifestHash,
    platform,
    runtime.bridgePath,
  );
  verifyPackagedSidecarRuntime(runtime.runtimeRoot, runtime.runtimeManifestHash);
  options.signal.throwIfAborted();
  const allocation = await prepareAlignmentWorkspace(
    options.stateRoot,
    platform,
    containment.helperPath,
    runtime.runtimeRoot,
  );
  try {
    const { prepared } = allocation;
    const installed = verifyPackagedSidecarRuntime(
      prepared.runtimeRoot,
      runtime.runtimeManifestHash,
    );
    const analysis = await LocalAnalysisService.open({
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
    await cleanupJournaledWorkspace(allocation);
  }
}
