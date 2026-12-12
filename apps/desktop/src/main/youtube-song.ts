import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { AnalysisRecipeSchema, canonicalSerialize } from "@open-chords/domain";

import type { AcquisitionJobs } from "./acquisition-jobs.ts";
import type { AcquisitionRuntimeOptions } from "./acquisition-runtime.ts";
import { createSidecarContainedAnalyzer, LocalAnalysisService } from "./local-analysis.ts";
import { LocalMediaService } from "./local-media.ts";
import type { LyricsDiscovery } from "./lyrics-discovery.ts";
import { preparePackagedWorkspace } from "./packaged-sidecar-proof-workspace.ts";
import type { ProjectLibrary } from "./project-library.ts";
import { verifyContainmentRuntime } from "./sidecar-containment-integrity.ts";
import { createNativeContainmentLauncher } from "./sidecar-containment-launcher.ts";
import { createExecutableNativeContainmentBroker } from "./sidecar-native-broker.ts";
import { verifyPackagedSidecarRuntime } from "./sidecar-runtime-integrity.ts";
import { createPromiseSidecarClient } from "./sidecar-session.ts";
import { canonicalYouTubeSource, type YouTubeMetadata } from "./youtube-source.ts";

type SongOptions = {
  onStage?: (stage: "project" | "chords" | "lyrics") => void;
  trace?: (stage: string) => void;
  acquisition: AcquisitionJobs;
  library: ProjectLibrary;
  lyrics: LyricsDiscovery;
  metadata: YouTubeMetadata;
  runtime: AcquisitionRuntimeOptions;
  stateRoot: string;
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
  options: Pick<SongOptions, "runtime" | "library" | "stateRoot">,
  projectId: string,
  media: LocalMediaService,
  activateUnedited = false,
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
  const prepared = preparePackagedWorkspace(platform, containment.helperPath, runtime.runtimeRoot);
  try {
    const installed = verifyPackagedSidecarRuntime(
      prepared.runtimeRoot,
      runtime.runtimeManifestHash,
    );
    const analysis = await LocalAnalysisService.open({
      activateUnedited,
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
      recipe: songRecipe(runtime.runtimeManifestHash),
    });
    return result.job.state === "succeeded";
  } finally {
    prepared.cleanup();
  }
}

async function importLyrics(
  options: SongOptions,
  projectId: string,
  videoId: string,
  title?: string,
  uploader?: string,
) {
  const discovery = options.lyrics;
  const generation = randomUUID();
  const candidates = await discovery
    .search({ provider: "youtube", query: videoId }, generation, projectId)
    .catch(() => []);
  // Music channels name the artist in the channel. Other uploaders often
  // supply the artist and track together in the video title.
  const credit = uploader?.endsWith(" - Topic") ? null : title?.match(/^(.+?)\s+[-–—]\s+(.+)$/u);
  const artist = credit?.[1]?.trim() ?? uploader?.replace(/\s+- Topic$/iu, "").trim();
  const track = (credit?.[2] ?? title)
    ?.trim()
    .replace(
      /\s*[([](?:official\s+)?(?:lyrics?|lyric video|music video|video|audio)[)\]]\s*$/iu,
      "",
    )
    .replace(/\.+$/u, "")
    .trim();
  const caption = candidates[0];
  let selection = caption
    ? await discovery.select(caption.id, generation, projectId).catch(() => undefined)
    : undefined;
  if (!selection && artist && track) {
    const matches = await discovery.search(
      { provider: "lrclib", query: (artist + " " + track).slice(0, 200) },
      generation,
      projectId,
    );
    const match = matches.find((item) =>
      item.label.toLowerCase().startsWith((track + " · " + artist + " · ").toLowerCase()),
    );
    if (match) selection = await discovery.select(match.id, generation, projectId);
  }
  if (!selection) return false;
  const current = await options.library.getSnapshot(projectId);
  if (!current) return false;
  return (
    "projectRevisionId" in
    (await options.library.addLyrics({
      projectId,
      expectedProjectRevisionId: current.projectRevisionId,
      ...selection,
    }))
  );
}

export async function openYouTubeSong(
  options: SongOptions,
  url: string,
): Promise<{ projectId?: string; songMessage?: string }> {
  const { videoId } = canonicalYouTubeSource(url).identity;
  const projectId =
    "project_youtube_" + createHash("sha256").update(videoId).digest("hex").slice(0, 32);
  let snapshot = await options.library.getSnapshot(projectId);
  let recording = "";
  const media = new LocalMediaService({
    library: options.library,
    pickFile: async () => recording,
  });
  const generation = randomUUID();
  media.activateGeneration(generation);
  try {
    if (!snapshot) {
      const songs = join(options.stateRoot, "imported-songs");
      await mkdir(songs, { recursive: true, mode: 0o700 });
      const folder = await mkdtemp(join(await realpath(songs), "song-"));
      recording = join(folder, "recording.wav");
      try {
        const job = await options.acquisition.start({ url }, recording);
        const completed = await options.acquisition.wait(job.id);
        if (completed.state !== "succeeded") {
          switch (completed.reason) {
            case "bot_check":
              return { songMessage: "YouTube requires verification to import this recording." };
            case "consent_required":
              return {
                songMessage: "YouTube requires consent before making this recording available.",
              };
            case "provider_unavailable":
              return { songMessage: "YouTube did not make the audio available for import." };
            case "offline":
              return { songMessage: "Turn off Offline Mode to import a YouTube song." };
            default:
              return {
                songMessage: `Could not import the audio from YouTube (${(completed.reason ?? completed.state).replaceAll("_", " ")}).`,
              };
          }
        }
        options.onStage?.("project");
        options.trace?.("creating_song_project");
        const metadata = await options.metadata.observe(url).catch(() => undefined);
        if (metadata) await options.library.observeYouTubeSource(videoId, metadata.observation);
        const selected = await media.pickLocalFile(generation);
        if (selected.kind !== "selected") throw new Error("Imported recording unavailable");
        await media.createProject({
          generationId: generation,
          capabilityId: selected.capabilityId,
          startSourceSample: 0,
          endSourceSample: selected.durationSamples,
          song: { projectId, videoId, title: metadata?.observation.title ?? videoId },
        });
      } finally {
        if (!(await options.library.getSnapshot(projectId)))
          await rm(folder, { recursive: true, force: true });
      }
      snapshot = await options.library.getSnapshot(projectId);
    }
    options.onStage?.("chords");
    options.trace?.("recognizing_chords");
    const analyzed =
      !!snapshot?.project.activeView ||
      (await recognizeChords(options, projectId, media).catch(() => false));
    const source = (await options.library.listYouTubeSources()).find(
      (s) => s.identity.kind === "youtube" && s.identity.videoId === videoId,
    );
    const observation = source?.metadataObservations.at(-1);
    options.trace?.(`chords=${analyzed ? "ready" : "failed"} looking_up_lyrics`);
    options.onStage?.("lyrics");
    const hasLyrics =
      !!snapshot?.project.activeView?.lyricsDocumentId ||
      (await importLyrics(
        options,
        projectId,
        videoId,
        observation?.title,
        observation?.uploader,
      ).catch(() => false));
    options.trace?.(`project_ready lyrics=${hasLyrics ? "ready" : "unavailable"}`);
    const message = [
      analyzed ? "" : "Chord recognition could not finish. Open the link again to retry.",
      hasLyrics ? "" : "Lyrics are unavailable for this recording.",
    ]
      .filter(Boolean)
      .join(" ");
    return { projectId, ...(message ? { songMessage: message } : {}) };
  } finally {
    await media.dispose();
  }
}
