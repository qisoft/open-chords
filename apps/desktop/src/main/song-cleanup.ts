import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { syncDirectory } from "./filesystem-durability.ts";
import { offlineMediaEntryId } from "./offline-media-cache.ts";
import type { StoredProjectPayload } from "./project-payload.ts";

export function recordingKey(
  videoId: string,
  snapshot: { canonicalAudioFingerprint: string; durationSamples: number },
) {
  return JSON.stringify([videoId, snapshot.canonicalAudioFingerprint, snapshot.durationSamples]);
}

export function songReferences(revisions: readonly { payload: StoredProjectPayload }[]) {
  const audio = new Set<string>(),
    videos = new Set<string>(),
    recordings = new Set<string>(),
    files = new Map<string, string>(),
    fingerprints = new Set<string>();
  for (const { payload } of revisions) {
    const range = payload.records.projectRange;
    const project = payload.envelope.payload;
    const info = project.extensions["openchords.youtube"];
    // Older YouTube imports were local WAV projects keyed by the video hash.
    const legacyVideo =
      info &&
      typeof info === "object" &&
      "videoId" in info &&
      typeof info.videoId === "string" &&
      /^[\w-]{11}$/.test(info.videoId) &&
      project.id ===
        "project_youtube_" + createHash("sha256").update(info.videoId).digest("hex").slice(0, 32)
        ? info.videoId
        : undefined;
    if (legacyVideo) videos.add(legacyVideo);
    for (const source of payload.records.sources) {
      if (source.identity.kind === "youtube") videos.add(source.identity.videoId);
      else {
        fingerprints.add(source.identity.fingerprint);
        if (legacyVideo && source.id === range.sourceId)
          for (const locator of source.locators)
            if (locator.kind === "local_file") files.set(locator.path, source.identity.fingerprint);
      }
      for (const snapshot of source.snapshots) {
        const videoId = source.identity.kind === "youtube" ? source.identity.videoId : legacyVideo;
        if (videoId) recordings.add(recordingKey(videoId, snapshot));
        if (source.id === range.sourceId)
          audio.add(
            offlineMediaEntryId({
              ...range,
              sourceSnapshotId: snapshot.id,
              canonicalAudioFingerprint: snapshot.canonicalAudioFingerprint,
              sampleRate: project.sampleRate,
            }),
          );
      }
    }
  }
  return { audio, videos, recordings, files, fingerprints };
}

async function managedFile(root: string, folders: string[], name: string, expectedHash?: string) {
  let parent = root;
  try {
    for (const part of folders) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) return;
    }
    const file = join(parent, name);
    const original = await lstat(file);
    if (!original.isFile()) return;
    if (expectedHash) {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const hash = createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        if ("sha256:" + hash.digest("hex") !== expectedHash) return;
      } finally {
        await handle.close();
      }
      const current = await lstat(file);
      if (
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        current.ctimeMs !== original.ctimeMs
      )
        return;
    }
    await rm(file);
    await syncDirectory(parent);
    for (let i = folders.length; i > 1; i--) {
      try {
        await rmdir(parent);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOTEMPTY" || error.code === "EEXIST")
        )
          break;
        throw error;
      }
      parent = dirname(parent);
      await syncDirectory(parent);
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export async function removeSongFiles(
  stateRoot: string,
  projectId: string,
  files: Map<string, string>,
) {
  for (const [path, fingerprint] of files) {
    const folder = basename(dirname(path));
    if (
      !/^song-[a-zA-Z0-9]{6}$/.test(folder) ||
      path !== join(stateRoot, "imported-songs", folder, "recording.wav")
    )
      continue;
    await managedFile(stateRoot, ["imported-songs", folder], "recording.wav", fingerprint);
  }
  await managedFile(stateRoot, ["song-analysis", projectId, "analysis-jobs"], "state.json");
}
