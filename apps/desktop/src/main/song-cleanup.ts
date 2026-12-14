import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { readBoundedFile } from "./bounded-file.ts";
import { syncDirectory } from "./filesystem-durability.ts";
import { offlineMediaEntryId } from "./offline-media-cache.ts";
import type { ProjectOwnedRecords } from "./project-library-records.ts";
import type { StoredProjectPayload } from "./project-payload.ts";

export function songReferences(
  stateRoot: string,
  revisions: readonly { payload: StoredProjectPayload; revision: { reason: string } }[],
  catalog: ReadonlyMap<string, ProjectOwnedRecords["sources"][number]["locators"]>,
) {
  const audio = new Set<string>(),
    videos = new Set<string>(),
    files = new Map<string, string>(),
    owned = new Map<string, string>(),
    allVideos = new Set<string>(),
    fingerprints = new Set<string>();
  for (const { payload, revision } of revisions) {
    const range = payload.records.projectRange;
    const project = payload.envelope.payload;
    const info = project.extensions["openchords.youtube"];
    // Older YouTube imports were local WAV projects keyed by the video hash.
    const legacyVideo =
      revision.reason === "created" &&
      info &&
      typeof info === "object" &&
      "videoId" in info &&
      typeof info.videoId === "string" &&
      /^[\w-]{11}$/.test(info.videoId) &&
      project.id ===
        "project_youtube_" + createHash("sha256").update(info.videoId).digest("hex").slice(0, 32)
        ? info.videoId
        : undefined;

    for (const source of payload.records.sources) {
      if (source.identity.kind === "youtube") {
        allVideos.add(source.identity.videoId);
        if (source.id === range.sourceId) videos.add(source.identity.videoId);
      } else {
        fingerprints.add(source.identity.fingerprint);
        if (source.id === range.sourceId && legacyVideo) {
          for (const locator of source.locators) {
            if (
              locator.kind !== "local_file" ||
              !/^song-[a-zA-Z0-9]{6}$/.test(basename(dirname(locator.path))) ||
              locator.path !==
                join(stateRoot, "imported-songs", basename(dirname(locator.path)), "recording.wav")
            )
              continue;
            owned.set(locator.path, source.identity.fingerprint);
            videos.add(legacyVideo);
            allVideos.add(legacyVideo);
          }
        }
        // A project copy may have no locators of its own. The catalog retains
        // the managed WAV path until the last reference to the source disappears.
        for (const locator of [...source.locators, ...(catalog.get(source.id) ?? [])])
          if (locator.kind === "local_file") files.set(locator.path, source.identity.fingerprint);
      }
      for (const snapshot of source.snapshots) {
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
  return { audio, videos, files, fingerprints, owned, allVideos };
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
  files: Map<string, string>,
  owned: Map<string, string>,
  shared: Set<string>,
) {
  for (const [path, fingerprint] of files) {
    const folder = basename(dirname(path));
    if (
      !/^song-[a-zA-Z0-9]{6}$/.test(folder) ||
      path !== join(stateRoot, "imported-songs", folder, "recording.wav")
    )
      continue;
    const parent = dirname(path);
    const marker = join(parent, ".managed-recording");
    try {
      if (!(await lstat(dirname(parent))).isDirectory() || !(await lstat(parent)).isDirectory())
        continue;
      // Preserve evidence from the original import while copies still use it.
      if (shared.has(fingerprint)) {
        if (owned.get(path) === fingerprint) {
          const temporary = marker + "." + randomUUID() + ".tmp";
          try {
            const handle = await open(temporary, "wx", 0o600);
            try {
              await handle.writeFile(fingerprint);
              await handle.sync();
            } finally {
              await handle.close();
            }
            await rename(temporary, marker);
            await syncDirectory(parent);
          } finally {
            await rm(temporary, { force: true });
          }
        }
        continue;
      }
      if (
        owned.get(path) !== fingerprint &&
        (await readBoundedFile(marker, 128)).toString() !== fingerprint
      )
        continue;
      await managedFile(stateRoot, ["imported-songs", folder], "recording.wav", fingerprint);
      await managedFile(
        stateRoot,
        ["imported-songs", folder],
        ".managed-recording",
        "sha256:" + createHash("sha256").update(fingerprint).digest("hex"),
      );
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
}

export async function removeSongAnalysis(stateRoot: string, projectId: string) {
  await managedFile(stateRoot, ["song-analysis", projectId, "analysis-jobs"], "state.json");
}
