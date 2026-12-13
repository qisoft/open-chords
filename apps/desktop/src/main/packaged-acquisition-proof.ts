import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { canonicalSerialize } from "@open-chords/domain";
import { app } from "electron";

import {
  EXPECTED_ACQUISITION_MANIFEST_SHA256,
  EXPECTED_ACQUISITION_POLICY_SHA256,
} from "./acquisition-build-metadata.ts";
import {
  openAcquisitionJobs,
  type AcquisitionJobsOptions,
  type AcquisitionJob,
} from "./acquisition-jobs.ts";
import { acquisitionProofFailureChain } from "./acquisition-proof-diagnostics.ts";
import { ACQUISITION_PROOF_MEDIA, oversizedDurationFixture } from "./acquisition-proof-fixture.ts";
import { openContainedAcquisitionAttempt } from "./acquisition-runtime.ts";
import { EXPECTED_CONTAINMENT_MANIFEST_SHA256 } from "./containment-build-metadata.ts";
import { LocalMediaService } from "./local-media.ts";
import { LyricsDiscovery } from "./lyrics-discovery.ts";
import { openNetworkMode } from "./network-mode.ts";
import { proveInitializationCleanupRecovery } from "./packaged-acquisition-fault-proof.ts";
import { proveAcquisitionFailureHistoryReopen } from "./packaged-acquisition-history-proof.ts";
import { proveAcquisitionStartCancellation } from "./packaged-acquisition-start-proof.ts";
import { proveOfflineAcquisitionReopen } from "./packaged-offline-acquisition-proof.ts";
import { proofTreeHashes } from "./packaged-proof-tree.ts";
import { canonicalWavFixture } from "./packaged-sidecar-proof.ts";
import { ProjectOwnedRecordsSchema } from "./project-library-records.ts";
import { openProjectLibrary } from "./project-library.ts";
import { EXPECTED_SIDECAR_MANIFEST_SHA256 } from "./sidecar-build-metadata.ts";
import { openYouTubeSong } from "./youtube-song.ts";
import { YouTubeMetadata } from "./youtube-source.ts";

type AcquisitionProofStage =
  | "application_ready"
  | "runtime_setup"
  | "extractor_run"
  | "artifact_verification"
  | "extractor_cleanup"
  | "jobs"
  | "jobs_bot_check"
  | "jobs_invalid_media"
  | "jobs_overlong"
  | "jobs_offline_cancel"
  | "jobs_closing"
  | "jobs_closed"
  | "snapshot_verification"
  | "failure_history"
  | "offline_reopen"
  | "network_reset"
  | "start_cancellation"
  | "initialization_cleanup"
  | "song_import"
  | "result_writing"
  | "complete";

export async function runPackagedAcquisitionProof() {
  const started = performance.now();
  let stage: AcquisitionProofStage = "application_ready";
  const reportStage = (next: AcquisitionProofStage) => {
    stage = next;
    writeSync(
      2,
      `Acquisition proof stage: ${stage} duration_ms=${Math.round(performance.now() - started)}\n`,
    );
  };
  reportStage(stage);
  try {
    await runAcquisitionProof(reportStage);
  } catch (cause) {
    writeSync(
      2,
      `Acquisition proof diagnostic: stage=${stage} code=${acquisitionProofFailureChain(cause)}\n`,
    );
    throw cause;
  }
}

async function runAcquisitionProof(reportStage: (stage: AcquisitionProofStage) => void) {
  const mac = process.platform === "darwin";
  const runtimeOptions = {
    runtimeRoot: mac
      ? join(
          process.resourcesPath,
          "../XPCServices/OpenChordsAnalysisService.xpc/Contents/Resources/open-chords-acquisition",
        )
      : join(process.resourcesPath, "open-chords-acquisition"),
    runtimeManifestHash: EXPECTED_ACQUISITION_MANIFEST_SHA256,
    containmentRoot: join(process.resourcesPath, "containment"),
    containmentManifestHash: EXPECTED_CONTAINMENT_MANIFEST_SHA256,
    ...(mac
      ? { bridgePath: join(process.resourcesPath, "../MacOS/open-chords-containment-bridge") }
      : {}),
  };
  reportStage("runtime_setup");
  const attempt = await openContainedAcquisitionAttempt(runtimeOptions);
  const media = Buffer.alloc(50_000, 42);
  let result;
  try {
    reportStage("extractor_run");
    result = await attempt.run({
      videoId: "aqz-KE-bpKQ",
      proof: true,
      network: {
        resolve: async () => ({ aliases: [], addresses: ["142.250.74.206"] }),
        request: async ({ url }) =>
          url.pathname === "/watch"
            ? new Response(
                JSON.stringify({
                  url: "https://rr1---sn-abcd.googlevideo.com/videoplayback?id=abc123&itag=140&source=youtube&mime=audio%2Fmp4",
                }),
              )
            : new Response(media, {
                headers: { "content-type": "audio/mp4", "content-length": String(media.length) },
              }),
      },
    });
    reportStage("artifact_verification");
    const artifact = await readFile(join(attempt.workspace, "media.bin"));
    if (
      !artifact.equals(media) ||
      result.artifact.sha256 !== createHash("sha256").update(media).digest("hex") ||
      !result.containment
    )
      throw new Error("acquisition_proof_failed");
  } finally {
    attempt.cleanup();
  }
  reportStage("extractor_cleanup");
  const removed = await lstat(attempt.workspace).then(
    () => false,
    (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT",
  );
  if (!removed) throw new Error("acquisition_proof_cleanup_failed");
  process.stderr.write("Acquisition proof stage: extractor_reaped\n");

  reportStage("jobs");
  const stateRoot = app.getPath("userData");
  const library = await openProjectLibrary({ stateRoot });
  const network = await openNetworkMode(stateRoot);
  const player = {
    playabilityStatus: { status: "OK" },
    videoDetails: {
      videoId: "aqz-KE-bpKQ",
      title: "Synthetic progressive fixture",
      lengthSeconds: "1",
      isLiveContent: false,
    },
    streamingData: {
      formats: [
        {
          itag: 18,
          url: "https://rr1---sn-abcd.googlevideo.com/videoplayback?id=abc123&itag=18&source=youtube&mime=video%2Fmp4",
          mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
          contentLength: String(ACQUISITION_PROOF_MEDIA.length),
          bitrate: 100000,
          width: 16,
          height: 16,
          quality: "small",
          audioQuality: "AUDIO_QUALITY_LOW",
          approxDurationMs: "100",
        },
      ],
    },
  };
  let botCheck = false;
  let mismatchedMedia = false;
  let oversizedDuration = false;
  let stallMedia = false;
  let mediaRequested: () => void = () => undefined;
  let streamCancelled = false;
  const transportCalls = { dns: 0, http: 0 };
  const jobOptions: AcquisitionJobsOptions = {
    stateRoot,
    library,
    network,
    runtime: runtimeOptions,
    validation: {
      ...runtimeOptions,
      runtimeRoot: mac
        ? join(
            process.resourcesPath,
            "../XPCServices/OpenChordsAnalysisService.xpc/Contents/Resources/open-chords-analysis",
          )
        : join(process.resourcesPath, "open-chords-analysis"),
      runtimeManifestHash: EXPECTED_SIDECAR_MANIFEST_SHA256,
    },
    policyHash: EXPECTED_ACQUISITION_POLICY_SHA256,
    networkTransport: {
      resolve: async () => {
        transportCalls.dns++;
        return { aliases: [], addresses: ["142.250.74.206"] };
      },
      request: async ({ url, headers }) => {
        transportCalls.http++;
        const responseMedia = mismatchedMedia
          ? canonicalWavFixture()
          : oversizedDuration
            ? oversizedDurationFixture()
            : ACQUISITION_PROOF_MEDIA;
        const currentPlayer = botCheck
          ? {
              playabilityStatus: {
                status: "LOGIN_REQUIRED",
                reason: "Sign in to confirm you're not a bot. private-provider-token",
              },
              videoDetails: {
                videoId: "aqz-KE-bpKQ",
                title: "Private fixture title",
                lengthSeconds: "1",
              },
            }
          : player;
        if (url.pathname === "/watch")
          return new Response(`var ytInitialPlayerResponse = ${JSON.stringify(currentPlayer)};`, {
            headers: { "content-type": "text/html" },
          });
        if (url.pathname === "/youtubei/v1/player")
          return new Response(JSON.stringify(currentPlayer), {
            headers: { "content-type": "application/json" },
          });
        if (url.pathname === "/videoplayback") {
          const range = /^bytes=(\d+)-(\d+)$/.exec(headers.range ?? "");
          if (!range || Number(range[2]) - Number(range[1]) >= 1024 * 1024)
            return new Response(null, { status: 403 });
        }
        if (url.pathname === "/videoplayback" && stallMedia)
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(ACQUISITION_PROOF_MEDIA.subarray(0, 1024));
              },
              pull() {
                mediaRequested();
                return new Promise<void>(() => undefined);
              },
              cancel() {
                streamCancelled = true;
              },
            }),
            {
              headers: {
                "content-type": "video/mp4",
                "content-length": String(ACQUISITION_PROOF_MEDIA.length),
              },
            },
          );
        if (url.pathname === "/videoplayback")
          return new Response(new Uint8Array(responseMedia), {
            headers: {
              "content-type": "video/mp4",
              "content-length": String(responseMedia.length),
            },
          });
        return new Response("var placeholder = 1;", {
          headers: { "content-type": "text/javascript" },
        });
      },
    },
  };
  const jobs = await openAcquisitionJobs(jobOptions);
  process.stderr.write("Acquisition proof stage: jobs_ready\n");
  let job;
  const failedJobs: AcquisitionJob[] = [];
  let libraryBaseline = "";
  let botCheckNoSnapshot = false;
  let offlineCancellationClean = false;
  let mismatchedMediaNoSnapshot = false;
  let oversizedDurationNoSnapshot = false;
  try {
    const started = await jobs.start({ url: "https://youtu.be/aqz-KE-bpKQ" });
    process.stderr.write(`Acquisition proof Job: ${started.state}\n`);
    job = await jobs.wait(started.id);
    process.stderr.write(`Acquisition proof Job: ${job.state}:${job.reason ?? "none"}\n`);
    if (job.state !== "succeeded") throw new Error("acquisition_proof_failed");
    const before = JSON.stringify(await library.listYouTubeSources());
    libraryBaseline = canonicalSerialize(await proofTreeHashes(library.activeRoot));
    reportStage("jobs_bot_check");
    botCheck = true;
    const rejected = await jobs.wait(
      (await jobs.start({ url: "https://youtu.be/aqz-KE-bpKQ" })).id,
    );
    botCheckNoSnapshot =
      rejected.state === "failed" &&
      rejected.reason === "bot_check" &&
      JSON.stringify(await library.listYouTubeSources()) === before &&
      !JSON.stringify(jobs.list()).includes("private-provider-token") &&
      !JSON.stringify(jobs.list()).includes("Private fixture title") &&
      (await readdir(join(stateRoot, "acquisition-jobs/workspaces"))).length === 0;
    failedJobs.push(rejected);
    botCheck = false;
    reportStage("jobs_invalid_media");
    mismatchedMedia = true;
    const invalidMedia = await jobs.wait(
      (await jobs.start({ url: "https://youtu.be/aqz-KE-bpKQ" })).id,
    );
    mismatchedMediaNoSnapshot =
      invalidMedia.state === "failed" &&
      invalidMedia.reason === "invalid_output" &&
      JSON.stringify(await library.listYouTubeSources()) === before &&
      (await readdir(join(stateRoot, "acquisition-jobs/workspaces"))).length === 0;
    failedJobs.push(invalidMedia);
    mismatchedMedia = false;
    reportStage("jobs_overlong");
    oversizedDuration = true;
    const overlong = await jobs.wait(
      (await jobs.start({ url: "https://youtu.be/aqz-KE-bpKQ" })).id,
    );
    oversizedDurationNoSnapshot =
      overlong.state === "failed" &&
      overlong.reason === "invalid_output" &&
      JSON.stringify(await library.listYouTubeSources()) === before &&
      (await readdir(join(stateRoot, "acquisition-jobs/workspaces"))).length === 0;
    failedJobs.push(overlong);
    oversizedDuration = false;
    reportStage("jobs_offline_cancel");
    stallMedia = true;
    const requested = new Promise<void>((resolveRequest) => {
      mediaRequested = resolveRequest;
    });
    const interrupted = await jobs.start({ url: "https://youtu.be/aqz-KE-bpKQ" });
    await Promise.race([
      requested,
      jobs.wait(interrupted.id).then(() => {
        throw new Error("acquisition_proof_failed");
      }),
    ]);
    const callsBeforeSwitch = { ...transportCalls };
    await network.setOffline(true);
    const cancelled = await jobs.wait(interrupted.id);
    failedJobs.push(cancelled);
    const switchTransportUnchanged =
      transportCalls.dns === callsBeforeSwitch.dns &&
      transportCalls.http === callsBeforeSwitch.http;
    const callsBeforeBlocked = { ...transportCalls };
    const blocked = await jobs.start({ url: "https://youtu.be/aqz-KE-bpKQ" });
    offlineCancellationClean =
      cancelled.state === "cancelled" &&
      streamCancelled &&
      switchTransportUnchanged &&
      blocked.state === "blocked" &&
      blocked.reason === "offline" &&
      blocked.attempts.length === 0 &&
      transportCalls.dns === callsBeforeBlocked.dns &&
      transportCalls.http === callsBeforeBlocked.http &&
      JSON.stringify(await library.listYouTubeSources()) === before &&
      (await readdir(join(stateRoot, "acquisition-jobs/workspaces"))).length === 0;
  } finally {
    reportStage("jobs_closing");
    await jobs.close();
    reportStage("jobs_closed");
  }
  reportStage("snapshot_verification");
  if (job.state !== "succeeded") throw new Error(`acquisition_job_${job.reason ?? "incomplete"}`);
  const snapshotPublished = (await library.listYouTubeSources()).some((source) =>
    source.snapshots.some((snapshot) => snapshot.id === job.snapshotId),
  );
  const reopened = await openProjectLibrary({ stateRoot });
  const acquiredSource = (await reopened.listYouTubeSources()).find((source) =>
    source.snapshots.some((snapshot) => snapshot.id === job.snapshotId),
  );
  const snapshotProjectCompatible =
    acquiredSource !== undefined &&
    ProjectOwnedRecordsSchema.safeParse({
      analysisManifests: [],
      exportReceipts: [],
      extensions: {},
      legacyManifestlessAnalysisRevisionIds: [],
      projectRange: {
        sourceId: acquiredSource.id,
        startSourceSample: 0,
        endSourceSample: acquiredSource.snapshots[0]!.durationSamples,
      },
      sources: [acquiredSource],
    }).success;
  const snapshotReopened = (await reopened.listYouTubeSources()).some((source) =>
    source.snapshots.some((snapshot) => snapshot.id === job.snapshotId),
  );
  reportStage("failure_history");
  const failureHistory = await proveAcquisitionFailureHistoryReopen(
    jobOptions,
    failedJobs,
    libraryBaseline,
  );
  reportStage("offline_reopen");
  const offlineReopen = await proveOfflineAcquisitionReopen(jobOptions);
  reportStage("network_reset");
  await network.setOffline(false);
  reportStage("song_import");
  stallMedia = false;
  const songJobs = await openAcquisitionJobs(jobOptions);
  let editorSongReady = false;
  try {
    const record = {
      id: 1,
      trackName: "Fixture song",
      artistName: "Fixture artist",
      albumName: null,
      duration: null,
      instrumental: false,
      syncedLyrics: null,
      plainLyrics: "Fixture line",
    };
    const metadata = new YouTubeMetadata({
      network,
      fetch: async () =>
        Response.json({ title: "Fixture artist - Fixture song.", author_name: "Fixture uploader" }),
    });
    const lyrics = new LyricsDiscovery(network, async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "lrclib.net") return new Response("", { status: 404 });
      return Response.json(url.pathname === "/api/search" ? [record] : record);
    });
    const songMedia = new LocalMediaService({ library, pickFile: async () => null });
    try {
      const song = await openYouTubeSong(
        {
          stateRoot,
          library,
          acquisition: songJobs,
          runtime: jobOptions.validation!,
          media: songMedia,
          saveOffline: false,
          signal: new AbortController().signal,
          metadata,
        },
        "https://youtu.be/aqz-KE-bpKQ",
      );
      if (!song.projectId) throw new Error("Missing recording");
      const original = await library.getSnapshot(song.projectId);
      if (!original || original.project.lyricsDocuments.length)
        throw new Error("Unexpected song lyrics");
      const matches = await lyrics.search(
        { provider: "lrclib", query: "Fixture song" },
        "proof",
        song.projectId,
      );
      if (matches.length !== 1) throw new Error("Missing fixture lyrics");
      const selected = await lyrics.select(matches[0]!.id, "proof", song.projectId);
      await library.addLyrics({
        projectId: song.projectId,
        expectedProjectRevisionId: original.projectRevisionId,
        ...selected,
      });
      const project = await library.getSnapshot(song.projectId);
      editorSongReady =
        !!project?.project.activeView?.analysisRevisionId &&
        project.project.lyricsDocuments.some((d) => d.text === "Fixture line");
      if (!editorSongReady) throw new Error("song_project_missing_analysis_or_lyrics");
    } finally {
      await songMedia.dispose();
      metadata.close();
      lyrics.cancel();
    }
  } finally {
    await songJobs.close();
  }
  reportStage("start_cancellation");
  const startCancellation = await proveAcquisitionStartCancellation(jobOptions);
  reportStage("initialization_cleanup");
  const initializationCleanupRecoverable = await proveInitializationCleanupRecovery(jobOptions);
  reportStage("result_writing");
  process.stdout.write(
    JSON.stringify({
      proof: "brokered-extractor",
      ...result.containment,
      mediaBytes: media.length,
      requests: result.counters.requests,
      activeStreams: result.counters.activeStreams,
      workspaceRemoved: removed,
      snapshotPublished,
      editorSongReady,
      snapshotReopened,
      snapshotProjectCompatible,
      jobState: job.state,
      botCheckNoSnapshot,
      offlineCancellationClean,
      ...offlineReopen,
      ...failureHistory,
      mismatchedMediaNoSnapshot,
      oversizedDurationNoSnapshot,
      initializationCleanupRecoverable,
      ...startCancellation,
      temporaryMediaRemoved:
        (await readdir(join(library.activeRoot, "source-snapshots", job.snapshotId!))).join() ===
        "snapshot.json",
    }) + "\n",
  );
  reportStage("complete");
}
