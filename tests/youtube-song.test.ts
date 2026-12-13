import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { monoPcmWav } from "@open-chords/testkit/media";
import { it, expect, vi } from "vitest";

import { createAcquiredSnapshot } from "../apps/desktop/src/main/acquired-snapshots.ts";
import {
  openAcquisitionJobs,
  type AcquisitionJob,
} from "../apps/desktop/src/main/acquisition-jobs.ts";
import { LocalMediaService } from "../apps/desktop/src/main/local-media.ts";
import { openNetworkMode } from "../apps/desktop/src/main/network-mode.ts";
import { openOfflineMediaCache } from "../apps/desktop/src/main/offline-media-cache.ts";
import { openProjectLibrary } from "../apps/desktop/src/main/project-library.ts";
import { YouTubeService } from "../apps/desktop/src/main/youtube-service.ts";
import { openYouTubeSong } from "../apps/desktop/src/main/youtube-song.ts";
import { YouTubeMetadata } from "../apps/desktop/src/main/youtube-source.ts";

vi.mock("../apps/desktop/src/main/song-recognition.ts", () => ({
  recognizeChords: async () => true,
}));
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const videoId = "AAAAAAAAAAA";
const url = "https://youtu.be/" + videoId;
const wav = monoPcmWav([0, 24, 128, 45]);

async function fixture() {
  const stateRoot = await realpath(await mkdtemp(join(tmpdir(), "oc-song-")));
  const library = await openProjectLibrary({ stateRoot });
  const network = await openNetworkMode(stateRoot);
  const offlineCache = await openOfflineMediaCache({ stateRoot, reserveBytes: 0 });
  const metadata = new YouTubeMetadata({
    network,
    fetch: async () => Response.json({ title: "Song", author_name: "Artist" }),
  });
  const acquisition = await openAcquisitionJobs({ stateRoot, network, library });
  const service = new YouTubeService({ network, metadata, offlineCache, library, acquisition });
  const createMedia = () => {
    const media = new LocalMediaService({ library, offlineCache, pickFile: async () => null });
    media.activateGeneration("generation_fixture");
    return media;
  };
  const media = createMedia();
  const controller = new AbortController();
  const options = {
    library,
    stateRoot,
    metadata,
    media,
    acquisition,
    signal: controller.signal,
    saveOffline: false,
    runtime: {
      runtimeRoot: "",
      runtimeManifestHash: "",
      containmentRoot: "",
      containmentManifestHash: "",
    },
  };
  let bytes = wav;
  let completed: AcquisitionJob;
  const start = vi.spyOn(acquisition, "start").mockImplementation(async (_input, readRecording) => {
    const hash = digest(bytes);
    const path = join(stateRoot, "fixture.wav");
    await writeFile(path, bytes);
    await readRecording?.(path);
    const now = new Date().toISOString();
    const id = randomUUID();
    const snapshot = createAcquiredSnapshot({
      id: "snapshot_pending",
      byteFingerprint: "sha256:" + hash,
      byteSize: bytes.length,
      canonicalAudioFingerprint: "sha256:" + digest(bytes.subarray(44)),
      durationSamples: (bytes.length - 44) / 2,
      metadataObservationIds: [],
      observedAt: now,
      selectedFormat: {
        providerFormatId: "140",
        container: "mp4",
        audioCodec: "aac",
        mimeType: "audio/mp4",
      },
      provenance: {
        kind: "youtube_acquisition",
        acquisitionAttemptId: "attempt_" + id,
        provider: "youtube",
        videoId,
        canonicalUrl: "https://www.youtube.com/watch?v=" + videoId,
        components: [{ id: "fixture", version: "1", hash: "sha256:" + hash }],
        policy: { id: "fixture", version: "1", hash: "sha256:" + hash },
        brokerSummary: {
          downloadedBytes: bytes.length,
          requestCount: 1,
          redirectCount: 0,
          wallTimeMs: 1,
        },
      },
    });
    const source = await library.publishYouTubeSnapshot({
      snapshot,
      mediaPath: path,
      canonicalPath: path,
      canonicalBytes: bytes.length,
      canonicalHash: hash,
      signal: controller.signal,
      beforePublication: async () => rm(path),
    });
    completed = {
      id,
      videoId,
      createdAt: now,
      updatedAt: now,
      state: "succeeded",
      sourceId: source.id,
      snapshotId: snapshot.id,
      attempts: [],
    };
    return completed;
  });
  vi.spyOn(acquisition, "wait").mockImplementation(async () => completed);
  return {
    options,
    createMedia,
    offlineCache,
    service,
    start,
    controller,
    changeAudio: () => {
      bytes = monoPcmWav([1, 2, 3, 4]);
    },
    close: async () => {
      await media.dispose();
      await service.close();
      await acquisition.close();
      await rm(stateRoot, { recursive: true, force: true });
    },
  };
}

it("binds playback, analysis and export to a verified Snapshot, with opt-in offline persistence and removal", async () => {
  const { options, offlineCache, start, service, close, createMedia } = await fixture();
  const { media, stateRoot, library } = options;
  try {
    const { projectId } = await openYouTubeSong(options, url);
    if (!projectId) throw new Error("Missing Project");
    const { records, envelope, projectRevisionId } = await library.readProject(projectId);
    expect(records.sources[0]?.identity).toEqual({ kind: "youtube", provider: "youtube", videoId });
    expect(records.sources[0]?.locators.some((locator) => locator.kind === "local_file")).toBe(
      false,
    );
    expect(envelope.payload.lyricsDocuments).toEqual([]);
    expect(await readdir(stateRoot)).not.toContain("imported-songs");
    expect(await offlineCache.list()).toEqual([]);
    expect(await media.getAnalysisSource(projectId)).toMatchObject({
      sourceSnapshotId: records.sources[0]?.snapshots[0]?.id,
    });
    const destinationPath = join(stateRoot, "staged.wav");
    await media.stageAnalysisInput({ destinationPath, projectId });
    expect(await readFile(destinationPath)).toEqual(wav);
    expect(
      await media.readVerifiedProjectRange(projectId, (range) =>
        range.readCanonicalPcm({ startProjectSample: 1, endProjectSample: 3 }),
      ),
    ).toEqual(wav.subarray(46, 50));
    const request = { generationId: "generation_fixture", projectId };
    const playback = await media.openPlayback(request);
    if (playback.kind !== "ready") throw new Error("Missing recording");
    expect(
      (
        await media.readPlaybackRange({
          capabilityId: playback.capabilityId,
          startByte: 42,
          endByteExclusive: 49,
        })
      ).bytes,
    ).toEqual(wav.subarray(42, 49));
    const fresh = createMedia();
    expect((await fresh.openPlayback(request)).kind).toBe("unavailable");
    expect(
      (await openYouTubeSong({ ...options, media: fresh, saveOffline: true }, url)).projectId,
    ).toBe(projectId);
    expect(start).toHaveBeenCalledTimes(2);
    expect((await library.readProject(projectId)).projectRevisionId).toBe(projectRevisionId);
    await fresh.dispose();
    const restored = createMedia();
    expect((await restored.openPlayback(request)).kind).toBe("ready");
    expect((await openYouTubeSong({ ...options, media: restored }, url)).projectId).toBe(projectId);
    expect(start).toHaveBeenCalledTimes(2);
    await restored.dispose();
    const entries = await service.perform({ type: "inspect_cache", offset: 0 });
    expect(entries.offlineMedia?.usedBytes).toBe(8);
    await service.perform({
      type: "remove_cached_audio",
      id: entries.offlineMedia!.entries[0]!.id,
    });
    expect(await offlineCache.list()).toEqual([]);
    const reopened = createMedia();
    expect((await reopened.openPlayback(request)).kind).toBe("unavailable");
    await reopened.dispose();
  } finally {
    await close();
  }
});

it("requires confirmation bound to changed PCM, preserves the first project and rejects unrelated identities", async () => {
  const { options, close, createMedia, changeAudio, start } = await fixture();
  const fresh = createMedia();
  try {
    const first = await openYouTubeSong(options, url);
    const original = await options.library.readProject(first.projectId!);
    changeAudio();
    const changed = await openYouTubeSong({ ...options, media: fresh }, url);
    expect(changed.changedAudio).toMatch(/^sha256:/);
    expect(changed.projectId).toBeUndefined();
    expect(options.library.listProjects()).toHaveLength(1);
    const confirmed = await openYouTubeSong(
      { ...options, media: fresh, confirmChangedAudio: changed.changedAudio },
      url,
    );
    expect(confirmed.projectId).toBeTruthy();
    expect(confirmed.projectId).not.toBe(first.projectId);
    expect((await options.library.readProject(first.projectId!)).projectRevisionId).toBe(
      original.projectRevisionId,
    );
    const other = "BBBBBBBBBBB";
    original.envelope.payload.id =
      "project_youtube_" + createHash("sha256").update(other).digest("hex").slice(0, 32);
    await options.library.createProject(original);
    const mismatch = await openYouTubeSong(options, "https://youtu.be/" + other);
    expect(mismatch.projectId).toBeUndefined();
    expect(mismatch.songMessage).toContain("different source");
    expect(start).toHaveBeenCalledTimes(3);
  } finally {
    await fresh.dispose();
    await close();
  }
});
