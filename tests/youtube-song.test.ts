import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sameYouTubeVideo, youTubeWatchUrl } from "@open-chords/contracts";
import { monoPcmWav } from "@open-chords/testkit/media";
import { it, expect, vi } from "vitest";

import { createAcquiredSnapshot } from "../apps/desktop/src/main/acquired-snapshots.ts";
import {
  openAcquisitionJobs,
  type AcquisitionJob,
} from "../apps/desktop/src/main/acquisition-jobs.ts";
import {
  LocalMediaReadLimitError,
  readCanonicalRecording,
  LocalMediaService,
} from "../apps/desktop/src/main/local-media.ts";
import { openNetworkMode } from "../apps/desktop/src/main/network-mode.ts";
import { openOfflineMediaCache } from "../apps/desktop/src/main/offline-media-cache.ts";
import {
  archivedProjectFor,
  writePortableProjectArchive,
} from "../apps/desktop/src/main/project-archive-format.ts";
import { ProjectArchiveImports } from "../apps/desktop/src/main/project-archive-imports.ts";
import { openProjectLibrary } from "../apps/desktop/src/main/project-library.ts";
import { SongRecording } from "../apps/desktop/src/main/song-recording.ts";
import { createYouTubeImportLog } from "../apps/desktop/src/main/youtube-import-log.ts";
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

async function fixture(fullCatalog = false) {
  const stateRoot = await realpath(await mkdtemp(join(tmpdir(), "oc-song-")));
  const library = await openProjectLibrary({ stateRoot });
  if (fullCatalog) {
    const sources = Array.from({ length: 1000 }, (_, i) => ({
      id: "source_test_" + i,
      identity: { kind: "youtube", provider: "youtube", videoId: String(i).padStart(11, "0") },
      snapshots: [],
      metadataObservations: [],
      locators: [],
    }));
    await writeFile(
      join(library.activeRoot, "youtube-sources.json"),
      JSON.stringify({ version: 1, sources }),
    );
  }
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
    changeAudio: (next = monoPcmWav([1, 2, 3, 4])) => {
      bytes = next;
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
    await options.media.deleteSong(first.projectId!, original.projectRevisionId, first.projectId!);
    changeAudio(monoPcmWav([9, 8, 7, 6]));
    const third = await openYouTubeSong(options, url);
    expect(third.changedAudio).toMatch(/^sha256:/);
    expect(third.projectId).toBeUndefined();
  } finally {
    await fresh.dispose();
    await close();
  }
});

it("restores an imported, non-default project to its original Snapshot without creating another project", async () => {
  const { options, createMedia, close, start } = await fixture();
  const fresh = createMedia();
  try {
    const first = await openYouTubeSong(options, url);
    const imported = await options.library.readProject(first.projectId!);
    const projectId = "project_archived_variant";
    imported.envelope.payload.id = projectId;
    const saved = await options.library.createProject(imported);
    const wrongUrl = await openYouTubeSong(
      { ...options, media: fresh, restoreProjectId: projectId },
      "https://youtu.be/BBBBBBBBBBB",
    );
    expect(wrongUrl.projectId).toBeUndefined();
    expect(start).toHaveBeenCalledTimes(1);
    const result = await openYouTubeSong(
      { ...options, media: fresh, restoreProjectId: projectId },
      url,
    );
    expect(result.projectId).toBe(projectId);
    expect((await options.library.readProject(projectId)).projectRevisionId).toBe(
      saved.projectRevisionId,
    );
    expect((await fresh.openPlayback({ projectId, generationId: "generation_fixture" })).kind).toBe(
      "ready",
    );
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    await fresh.dispose();
    await close();
  }
});

it("cancels the metadata request with the song operation", async () => {
  const { options, controller, close } = await fixture();
  const started = Promise.withResolvers<void>();
  const network = await openNetworkMode(options.stateRoot);
  const metadata = new YouTubeMetadata({
    network,
    fetch: async (_url, init) =>
      new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), {
          once: true,
        });
        started.resolve();
      }),
  });
  try {
    const pending = openYouTubeSong({ ...options, metadata }, url);
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(options.library.listProjects()).toHaveLength(0);
  } finally {
    metadata.close();
    await close();
  }
});

it("streams a 24 minute recording beyond the cache limit and keeps it available to existing readers", async () => {
  const length = 24 * 60 * 48_000 * 2;
  const pcm = await SongRecording.fromReader(
    length,
    async (start, end) => {
      expect(end - start).toBeLessThanOrEqual(1024 * 1024);
      return Buffer.alloc(end - start, start === 0 ? 1 : 2);
    },
    new AbortController().signal,
  );
  const reader = pcm.retain();
  await pcm.release();
  try {
    expect(await reader.read(0, 4)).toEqual(Buffer.alloc(4, 1));
    expect(await reader.read(length - 4, length)).toEqual(Buffer.alloc(4, 2));
  } finally {
    await reader.release();
  }
  await expect(reader.read(0, 4)).rejects.toThrow("Invalid recording range");
});

it("expires old log events even if the same small log is still active", async () => {
  const root = await mkdtemp(join(tmpdir(), "oc-log-"));
  const day = 86400000;
  let now = Date.now() - 8 * day;
  try {
    const log = createYouTubeImportLog(root, () => now);
    log.trace("old");
    now += 4 * day;
    log.trace("current");
    now += 4 * day;
    const reopened = createYouTubeImportLog(root, () => now);
    expect(await readFile(reopened.path, "utf8")).toEqual(
      new Date(now - 4 * day).toISOString() + " current\n",
    );
    now += 4 * day;
    expect(await readFile(reopened.path, "utf8")).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects incomplete or cancelled reads before handing off a short recording", async () => {
  const controller = new AbortController();
  await expect(
    SongRecording.fromReader(4, async () => Buffer.alloc(2), controller.signal),
  ).rejects.toThrow("Incomplete recording");
  await expect(
    SongRecording.fromReader(
      4,
      async () => {
        controller.abort();
        return Buffer.alloc(4);
      },
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
});

it("reconnects the original project when restoring a variant after the video reverted", async () => {
  const { options, createMedia, changeAudio, close } = await fixture();
  const nextMedia = createMedia();
  const reopened = createMedia();
  try {
    const original = await openYouTubeSong(options, url);
    const before = await options.library.readProject(original.projectId!);
    changeAudio();
    const response = await openYouTubeSong({ ...options, media: nextMedia }, url);
    const variant = await openYouTubeSong(
      { ...options, media: nextMedia, confirmChangedAudio: response.changedAudio },
      url,
    );
    expect(variant.projectId).toBeTruthy();
    changeAudio(wav);
    const restored = await openYouTubeSong(
      { ...options, media: reopened, restoreProjectId: variant.projectId! },
      url,
    );
    expect(restored).toEqual({ projectId: original.projectId });
    expect(options.library.listProjects()).toHaveLength(2);
    expect((await options.library.readProject(original.projectId!)).projectRevisionId).toBe(
      before.projectRevisionId,
    );
    expect(
      (
        await reopened.openPlayback({
          projectId: original.projectId!,
          generationId: "generation_fixture",
        })
      ).kind,
    ).toBe("ready");
    expect(
      (
        await reopened.openPlayback({
          projectId: variant.projectId!,
          generationId: "generation_fixture",
        })
      ).kind,
    ).toBe("unavailable");
  } finally {
    await nextMedia.dispose();
    await reopened.dispose();
    await close();
  }
});

it("retains the archived snapshot binding even if the global catalog acquired the video twice", async () => {
  const { options, createMedia, offlineCache, close } = await fixture();
  const fresh = createMedia();
  const reopened = createMedia();
  try {
    const first = await openYouTubeSong(options, url);
    const original = await options.library.readProject(first.projectId!);
    const { document } = archivedProjectFor(original);
    const projectId = "project_archived_audio";
    document.envelope.payload.id = projectId;
    const sourceSnapshotId = document.records.sources[0]!.snapshots[0]!.id;
    const path = join(options.stateRoot, "archived.ocarchive");
    await writeFile(
      path,
      writePortableProjectArchive({
        document,
        media: {
          bytes: wav.subarray(44),
          channels: 1,
          encoding: "pcm_s16le",
          sampleRate: 48000,
          sourceSnapshotId,
          ...document.records.projectRange,
        },
      }).archive,
    );
    await openYouTubeSong({ ...options, media: fresh }, url);
    expect(
      options.library.getSourceById(document.records.projectRange.sourceId)?.snapshots,
    ).toHaveLength(2);
    const imports = new ProjectArchiveImports({
      library: options.library,
      cache: offlineCache,
      pickArchive: async () => path,
    });
    expect(await imports.importArchive({ adoptOfflineMedia: true })).toMatchObject({
      state: "imported",
      projectId,
      offlineMedia: { state: "cached", verification: "snapshot_fingerprint" },
    });
    expect(await reopened.getAnalysisSource(projectId)).toMatchObject({ sourceSnapshotId });
    expect(
      (await reopened.openPlayback({ projectId, generationId: "generation_fixture" })).kind,
    ).toBe("ready");
    expect(await reopened.connectYouTubeRecording(projectId, videoId, false)).toBe("ready");
  } finally {
    await fresh.dispose();
    await reopened.dispose();
    await close();
  }
});

it("keeps verified playback available for analysis and export while a replacement is being imported", async () => {
  const { options, createMedia, changeAudio, close } = await fixture();
  const fresh = createMedia();
  try {
    const first = await openYouTubeSong(options, url);
    const projectId = first.projectId!;
    const media = options.media;
    expect((await media.openPlayback({ generationId: "generation_fixture", projectId })).kind).toBe(
      "ready",
    );
    const replacement = monoPcmWav([4, 3, 2, 1]);
    changeAudio(replacement);
    const changed = await openYouTubeSong({ ...options, media: fresh }, url);
    const second = await openYouTubeSong(
      { ...options, media: fresh, confirmChangedAudio: changed.changedAudio },
      url,
    );
    const pcm = SongRecording.fromBytes(replacement.subarray(44));
    try {
      await media.connectYouTubeRecording(second.projectId!, videoId, false, pcm);
    } finally {
      await pcm.release();
    }
    const destinationPath = join(options.stateRoot, "staged-old-song.wav");
    await media.stageAnalysisInput({ destinationPath, projectId });
    expect(await readFile(destinationPath)).toEqual(wav);
    expect(
      await media.readVerifiedProjectRange(projectId, (range) =>
        range.readCanonicalPcm({ startProjectSample: 0, endProjectSample: 4 }),
      ),
    ).toEqual(wav.subarray(44));
    await media.revokeGeneration("generation_fixture");
    expect(await media.connectYouTubeRecording(projectId, videoId, false)).toBe("missing");
  } finally {
    await fresh.dispose();
    await close();
  }
});

it("bounds concurrent YouTube playback reads and releases permits", async () => {
  const { options, close } = await fixture();
  try {
    const { projectId } = await openYouTubeSong(options, url);
    const playback = await options.media.openPlayback({
      generationId: "generation_fixture",
      projectId: projectId!,
    });
    if (playback.kind !== "ready") throw new Error("Missing playback");
    const read = () =>
      options.media.readPlaybackRange({ capabilityId: playback.capabilityId, startByte: 44 });
    const requests = Array.from({ length: 8 }, read);
    await expect(read()).rejects.toBeInstanceOf(LocalMediaReadLimitError);
    await Promise.all(requests);
    expect((await read()).bytes).toEqual(wav.subarray(44));
  } finally {
    await close();
  }
});

it("falls back to the video ID at metadata capacity but propagates source conflicts", async () => {
  const { options, close } = await fixture(true);
  try {
    const result = await openYouTubeSong(options, url);
    const project = await options.library.readProject(result.projectId!);
    expect(project.envelope.payload.extensions["openchords.youtube"]).toEqual({
      videoId,
      title: videoId,
    });
    expect(project.records.sources[0]?.metadataObservations).toEqual([]);
  } finally {
    await close();
  }
  const other = await fixture();
  try {
    vi.spyOn(other.options.library, "observeYouTubeSource").mockRejectedValueOnce(
      new Error("Source identity conflict"),
    );
    await expect(openYouTubeSong(other.options, url)).rejects.toThrow("Source identity conflict");
    expect(other.options.library.listProjects()).toEqual([]);
  } finally {
    await other.close();
  }
});

it("aborts verification before opening a cancelled YouTube recording", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(readCanonicalRecording("absent.wav", controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
});

it.each([true, false])(
  "keeps archived YouTube audio playback-only until reacquired (saveOffline=%s)",
  async (saveOffline) => {
    const origin = await fixture();
    const destination = await fixture();
    const { options, offlineCache, start } = destination;
    const { library, media, stateRoot } = options;
    try {
      const first = await openYouTubeSong(origin.options, url);
      const original = await origin.options.library.readProject(first.projectId!);
      const { document } = archivedProjectFor(original);
      const projectId = "project_archived_variant";
      document.envelope.payload.id = projectId;
      const sourceSnapshotId = document.records.sources[0]!.snapshots[0]!.id;
      const path = join(stateRoot, "import.ocarchive");
      const archive = writePortableProjectArchive({
        document,
        media: {
          bytes: wav.subarray(44),
          channels: 1,
          encoding: "pcm_s16le",
          sampleRate: 48000,
          sourceSnapshotId,
          ...document.records.projectRange,
        },
      });
      await writeFile(path, archive.archive);
      const imports = new ProjectArchiveImports({
        library,
        cache: offlineCache,
        pickArchive: async () => path,
      });
      for (const state of ["imported", "already_present"]) {
        expect(await imports.importArchive({ adoptOfflineMedia: true })).toMatchObject({
          state,
          projectId,
          offlineMedia: { verification: "archive_attested" },
        });
      }
      const playback = await media.openPlayback({ projectId, generationId: "generation_fixture" });
      expect(playback).toMatchObject({ kind: "ready", offlineVerification: "archive_attested" });
      if (playback.kind !== "ready") throw new Error("Missing archived recording");
      expect(
        (await media.readPlaybackRange({ capabilityId: playback.capabilityId, startByte: 44 }))
          .bytes,
      ).toEqual(wav.subarray(44));
      const destinationPath = join(stateRoot, "stage.wav");
      await expect(media.stageAnalysisInput({ destinationPath, projectId })).rejects.toThrow(
        "Reopen the link",
      );
      await expect(
        media.readVerifiedProjectRange(projectId, async () => undefined),
      ).rejects.toThrow("Reopen the link");
      expect(await media.connectYouTubeRecording(projectId, videoId, true)).toBe("missing");
      const supplied = SongRecording.fromBytes(wav.subarray(44));
      try {
        await expect(
          media.connectYouTubeRecording(projectId, videoId, true, supplied),
        ).rejects.toThrow("No matching YouTube acquisition");
      } finally {
        await supplied.release();
      }
      expect(start).not.toHaveBeenCalled();
      expect((await offlineCache.list())[0]).toMatchObject({
        verification: "archive_attested",
        origin: { kind: "portable_project_archive" },
      });
      const entry = (await offlineCache.list())[0]!;
      await offlineCache.store({
        range: entry.range,
        bytes: wav.subarray(44),
        verification: "snapshot_fingerprint",
        origin: "youtube_acquisition",
      });
      expect(await imports.importArchive({ adoptOfflineMedia: true })).toMatchObject({
        offlineMedia: { state: "already_cached", verification: "archive_attested" },
      });
      expect(
        await media.openPlayback({ projectId, generationId: "generation_fixture" }),
      ).toMatchObject({ offlineVerification: "archive_attested" });
      await offlineCache.remove(entry.id);
      await imports.importArchive({ adoptOfflineMedia: true });
      const historyUrl = youTubeWatchUrl(videoId);
      expect(sameYouTubeVideo(url, historyUrl)).toBe(true);
      const restored = await openYouTubeSong(
        {
          ...options,
          saveOffline,
          ...(sameYouTubeVideo(url, historyUrl) ? { restoreProjectId: projectId } : {}),
        },
        historyUrl,
      );
      expect(restored.projectId).toBe(projectId);
      expect(start).toHaveBeenCalledTimes(1);
      expect((await offlineCache.list())[0]).toMatchObject({
        verification: saveOffline ? "snapshot_fingerprint" : "archive_attested",
        origin: { kind: saveOffline ? "youtube_acquisition" : "portable_project_archive" },
      });
      const reopened = new LocalMediaService({
        library: await openProjectLibrary({ stateRoot }),
        offlineCache: await openOfflineMediaCache({ stateRoot, reserveBytes: 0 }),
        pickFile: async () => null,
      });
      reopened.activateGeneration("generation_fixture");
      try {
        expect(
          await reopened.openPlayback({ projectId, generationId: "generation_fixture" }),
        ).toMatchObject({ offlineVerification: "snapshot_fingerprint" });
        await reopened.stageAnalysisInput({ destinationPath, projectId });
        expect(await readFile(destinationPath)).toEqual(wav);
      } finally {
        await reopened.dispose();
      }
    } finally {
      await origin.close();
      await destination.close();
    }
  },
);

it("retains the selected project across canonical URL variants only", () => {
  expect(sameYouTubeVideo(url, url)).toBe(true);
  expect(sameYouTubeVideo(url, youTubeWatchUrl(videoId) + "&t=15")).toBe(true);
  expect(sameYouTubeVideo(url, "https://www.youtube.com/shorts/" + videoId)).toBe(true);
  expect(sameYouTubeVideo(url, youTubeWatchUrl("BBBBBBBBBBB"))).toBe(false);
  expect(sameYouTubeVideo(url, youTubeWatchUrl(videoId) + "&v=BBBBBBBBBBB")).toBe(false);
  expect(sameYouTubeVideo(url, "https://example.com/watch?v=" + videoId)).toBe(false);
});

it("deletes saved YouTube metadata, recording and playback only after confirming the current song", async () => {
  const { options, offlineCache, close } = await fixture();
  const { library, media, stateRoot } = options;
  try {
    const { projectId } = await openYouTubeSong({ ...options, saveOffline: true }, url);
    if (!projectId) throw new Error("Missing project");
    const { projectRevisionId } = await library.readProject(projectId);
    expect(library.songSummary(projectId)).toMatchObject({ title: "Song", artist: "Artist" });
    const playback = await media.openPlayback({ generationId: "generation_fixture", projectId });
    if (playback.kind !== "ready") throw new Error("Missing playback");
    await expect(media.deleteSong(projectId, projectRevisionId, "another")).rejects.toThrow(
      /confirmation/,
    );
    await expect(media.deleteSong(projectId, "stale", projectId)).rejects.toThrow(/stale/);
    expect(await offlineCache.list()).toHaveLength(1);
    await media.deleteSong(projectId, projectRevisionId, projectId);
    await expect(
      media.readPlaybackRange({ capabilityId: playback.capabilityId, startByte: 0 }),
    ).rejects.toThrow(/unavailable/);
    expect(await offlineCache.list()).toEqual([]);
    const reopened = await openProjectLibrary({ stateRoot });
    expect(reopened.listProjects()).toEqual([]);
    expect(await reopened.listYouTubeSources()).toEqual([]);
    expect(await readdir(join(reopened.activeRoot, "source-snapshots"))).toEqual([]);
  } finally {
    await close();
  }
});

it.each(["same", "changed", "declined", "reacquired"])(
  "restores archives after deletion and a second acquisition (%s)",
  async (variant) => {
    const { options, createMedia, offlineCache, close, changeAudio } = await fixture();
    const fresh = createMedia();
    try {
      const { projectId } = await openYouTubeSong(options, url);
      const original = await options.library.readProject(projectId!);
      const path = join(options.stateRoot, "backup.ocarchive");
      const { document } = archivedProjectFor(original);
      await writeFile(path, writePortableProjectArchive({ document }).archive);
      if (variant === "changed" || variant === "declined") changeAudio();
      const response = await openYouTubeSong({ ...options, media: fresh }, url);
      if (variant === "changed") {
        await openYouTubeSong(
          { ...options, media: fresh, confirmChangedAudio: response.changedAudio },
          url,
        );
      }
      expect(options.library.listProjects()).toHaveLength(variant === "changed" ? 2 : 1);
      expect(await readdir(join(options.library.activeRoot, "source-snapshots"))).toHaveLength(
        variant === "changed" ? 3 : 2,
      );
      await options.media.deleteSong(projectId!, original.projectRevisionId, projectId!);
      expect(await options.library.listYouTubeSources()).toHaveLength(
        variant === "changed" ? 1 : 0,
      );
      if (variant === "changed" || variant === "reacquired") {
        const survivor = options.library.listProjects()[0]?.projectId;
        const again = createMedia();
        try {
          const opened = await openYouTubeSong({ ...options, media: again }, url);
          if (survivor && opened.projectId !== survivor)
            throw new Error("Did not reopen surviving recording");
        } finally {
          await again.dispose();
        }
      }
      expect(options.library.listProjects()).toHaveLength(
        variant === "changed" || variant === "reacquired" ? 1 : 0,
      );
      const imports = new ProjectArchiveImports({
        library: options.library,
        cache: offlineCache,
        pickArchive: async () => path,
      });
      expect(await imports.importArchive({ adoptOfflineMedia: false })).toMatchObject({
        state: "imported",
      });
    } finally {
      await fresh.dispose();
      await close();
    }
  },
);

it("keeps independently registered secondary videos when deleting an imported archive", async () => {
  const { options, offlineCache, close } = await fixture();
  const { library, media } = options;
  try {
    const { projectId } = await openYouTubeSong(options, url);
    const original = await library.readProject(projectId!);
    const { document } = archivedProjectFor(original);
    const secondary = await library.observeYouTubeSource("BBBBBBBBBBB", {
      id: "metadata_other",
      observedAt: "2026-09-09T10:00:00Z",
      provider: "youtube",
      title: "Other",
    });
    document.records.sources.push(secondary);
    const path = join(options.stateRoot, "backup.ocarchive");
    await writeFile(path, writePortableProjectArchive({ document }).archive);
    await media.deleteSong(projectId!, original.projectRevisionId, projectId!);
    const imports = new ProjectArchiveImports({
      library,
      cache: offlineCache,
      pickArchive: async () => path,
    });
    expect(await imports.importArchive({ adoptOfflineMedia: false })).toMatchObject({
      state: "imported",
    });
    const id = library.listProjects()[0]!.projectId;
    await media.deleteSong(id, (await library.readProject(id)).projectRevisionId, id);
    expect(await library.listYouTubeSources()).toEqual([secondary]);
  } finally {
    await close();
  }
});

it("restores archive-attested audio after deleting and reacquiring a different recording", async () => {
  const { options, offlineCache, changeAudio, createMedia, close } = await fixture();
  const fresh = createMedia();
  const { library, media, stateRoot } = options;
  try {
    const { projectId } = await openYouTubeSong(options, url);
    const original = await library.readProject(projectId!);
    const { document } = archivedProjectFor(original);
    const path = join(stateRoot, "old.ocarchive");
    await writeFile(
      path,
      writePortableProjectArchive({
        document,
        media: {
          bytes: wav.subarray(44),
          channels: 1,
          encoding: "pcm_s16le",
          sampleRate: 48000,
          sourceSnapshotId: document.records.sources[0]!.snapshots[0]!.id,
          ...document.records.projectRange,
        },
      }).archive,
    );
    await media.deleteSong(projectId!, original.projectRevisionId, projectId!);
    changeAudio();
    await openYouTubeSong({ ...options, media: fresh }, url);
    const imports = new ProjectArchiveImports({
      library,
      cache: offlineCache,
      pickArchive: async () => path,
    });
    expect(await imports.importArchive({ adoptOfflineMedia: true })).toMatchObject({
      state: "imported",
      offlineMedia: { verification: "archive_attested" },
    });
    expect(library.listProjects()).toHaveLength(2);
  } finally {
    await fresh.dispose();
    await close();
  }
});

it("reopens the only saved variant without acquiring it again after deleting the original", async () => {
  const { options, createMedia, changeAudio, start, close } = await fixture();
  const next = createMedia(),
    again = createMedia();
  try {
    const { projectId } = await openYouTubeSong(options, url);
    const original = await options.library.readProject(projectId!);
    changeAudio();
    const { changedAudio } = await openYouTubeSong({ ...options, media: next }, url);
    const variant = await openYouTubeSong(
      { ...options, media: next, saveOffline: true, confirmChangedAudio: changedAudio },
      url,
    );
    await options.media.deleteSong(projectId!, original.projectRevisionId, projectId!);
    start.mockClear();
    expect((await openYouTubeSong({ ...options, media: again }, url)).projectId).toBe(
      variant.projectId,
    );
    expect(start).not.toHaveBeenCalled();
  } finally {
    await again.dispose();
    await next.dispose();
    await close();
  }
});
