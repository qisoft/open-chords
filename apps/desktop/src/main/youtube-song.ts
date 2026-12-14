import { createHash } from "node:crypto";

import type { AcquisitionJobs } from "./acquisition-jobs.ts";
import {
  buildUnanalyzedProjectEnvelope,
  LocalMediaCapabilityUnavailableError,
  LocalMediaReadLimitError,
  type LocalMediaService,
  readCanonicalRecording,
  youTubeRecordingRange,
} from "./local-media.ts";
import { OfflineMediaBlockedError } from "./offline-media-cache.ts";
import { ProjectOwnedRecordsSchema } from "./project-library-records.ts";
import type { ProjectLibrary } from "./project-library.ts";
import { recognizeChords } from "./song-recognition.ts";
import type { SongRecording } from "./song-recording.ts";
import { YouTubeMetadataCapacityError } from "./youtube-source-records.ts";
import { canonicalYouTubeSource, type YouTubeMetadata } from "./youtube-source.ts";

type SongOptions = Parameters<typeof recognizeChords>[0] & {
  signal: AbortSignal;
  onStage?: (stage: "project" | "chords" | "lyrics") => void;
  trace?: (stage: string) => void;
  acquisition: AcquisitionJobs;
  library: ProjectLibrary;
  media: LocalMediaService;
  metadata: YouTubeMetadata;
  saveOffline: boolean;
  restoreProjectId?: string;
  confirmChangedAudio?: string | undefined;
};

const projectKey = (videoId: string) =>
  "project_youtube_" + createHash("sha256").update(videoId).digest("hex").slice(0, 32);

async function matchingProjectKey(library: ProjectLibrary, videoId: string, fingerprint: string) {
  const original = projectKey(videoId);
  if (await library.getSnapshot(original)) {
    const { records } = await library.readProject(original);
    try {
      if (youTubeRecordingRange(records, videoId).canonicalAudioFingerprint === fingerprint)
        return original;
    } catch (error) {
      // An unrelated imported project can occupy the default ID.
      if (!(error instanceof LocalMediaCapabilityUnavailableError)) throw error;
    }
  }
  return projectKey(videoId + ":" + fingerprint);
}

async function acquire(
  { acquisition, signal }: SongOptions,
  url: string,
  receive: (recording: SongRecording) => void,
) {
  signal.throwIfAborted();
  const job = await acquisition.start({ url }, async (path) => {
    signal.throwIfAborted();
    receive(await readCanonicalRecording(path, signal));
  });
  const cancel = () => {
    void acquisition.cancel(job.id).catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const completed = await acquisition.wait(job.id);
    signal.throwIfAborted();
    return completed;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function openYouTubeSong(
  options: SongOptions,
  url: string,
): Promise<{ projectId?: string; songMessage?: string; changedAudio?: string }> {
  const { videoId } = canonicalYouTubeSource(url).identity;
  const { library, media, signal } = options;
  let projectId = options.restoreProjectId ?? projectKey(videoId);
  let snapshot = await library.getSnapshot(projectId);
  const survivors =
    !snapshot && !options.restoreProjectId
      ? library.youtubeRecordingProjects(videoId).flatMap((candidate) => {
          try {
            return [
              {
                projectId: candidate.projectId,
                range: youTubeRecordingRange(candidate.records, videoId),
              },
            ];
          } catch (error) {
            if (!(error instanceof LocalMediaCapabilityUnavailableError)) throw error;
            return [];
          }
        })
      : [];
  let available = false;
  signal.throwIfAborted();
  if (options.restoreProjectId && !snapshot)
    return {
      songMessage: "This song is no longer available. Open the Library and choose another song.",
    };
  if (snapshot) {
    try {
      available =
        (await media.connectYouTubeRecording(projectId, videoId, false, undefined, signal)) ===
        "ready";
    } catch (error) {
      if (!(error instanceof LocalMediaCapabilityUnavailableError)) throw error;
      return {
        songMessage:
          "This project belongs to a different source. Open it from the Library to check or relink the recording.",
      };
    }
  }
  if (survivors.length === 1) {
    const id = survivors[0]!.projectId;
    available =
      (await media.connectYouTubeRecording(id, videoId, false, undefined, signal)) === "ready";
    if (available) {
      projectId = id;
      snapshot = await library.getSnapshot(id);
    }
  }
  if (!available) {
    const captured: { recording?: SongRecording } = {};
    try {
      const completed = await acquire(options, url, (recording) => {
        captured.recording = recording;
      });
      const { recording } = captured;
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
      const source = (await library.listYouTubeSources()).find(
        (item) => item.id === completed.sourceId,
      );
      const acquired = source?.snapshots.find((item) => item.id === completed.snapshotId);
      if (
        !recording ||
        source?.identity.kind !== "youtube" ||
        source.identity.videoId !== videoId ||
        acquired?.provenance.kind !== "youtube_acquisition" ||
        acquired.provenance.videoId !== videoId ||
        acquired.durationSamples * 2 !== recording.length ||
        acquired.canonicalAudioFingerprint !== recording.fingerprint
      )
        throw new Error("Unverified YouTube recording");
      signal.throwIfAborted();
      if (!snapshot) {
        // A changed recording can outlive the original project. Prefer its
        // exact binding, otherwise use a survivor for the confirmation below.
        const variant = projectKey(videoId + ":" + acquired.canonicalAudioFingerprint);
        const exact = survivors.filter(
          ({ range }) => range.canonicalAudioFingerprint === acquired.canonicalAudioFingerprint,
        );
        const survivor =
          exact.find((item) => item.projectId === variant) ?? exact[0] ?? survivors[0];
        if (survivor) {
          projectId = survivor.projectId;
          snapshot = await library.getSnapshot(projectId);
        }
      }
      if (snapshot) {
        const previous = youTubeRecordingRange(
          (await library.readProject(projectId)).records,
          videoId,
        );
        if (previous.canonicalAudioFingerprint !== acquired.canonicalAudioFingerprint) {
          projectId = await matchingProjectKey(
            library,
            videoId,
            acquired.canonicalAudioFingerprint,
          );
          snapshot = await library.getSnapshot(projectId);
          if (!snapshot && options.confirmChangedAudio !== acquired.canonicalAudioFingerprint) {
            return {
              changedAudio: acquired.canonicalAudioFingerprint,
              songMessage:
                "This recording has changed. Analyze it as a new song? Your original song and edits will stay in the Library.",
            };
          }
        }
      }
      signal.throwIfAborted();
      if (!snapshot) {
        options.onStage?.("project");
        options.trace?.("creating_song_project");
        let observation = source.metadataObservations.at(-1);
        if (!observation) {
          const metadata = await options.metadata.observe(url, signal).catch(() => undefined);
          signal.throwIfAborted();
          if (metadata) {
            try {
              await library.observeYouTubeSource(videoId, metadata.observation, signal);
              observation = metadata.observation;
            } catch (error) {
              signal.throwIfAborted();
              if (!(error instanceof YouTubeMetadataCapacityError)) throw error;
              options.trace?.("metadata_catalog_full");
            }
          }
        }
        const envelope = buildUnanalyzedProjectEnvelope({
          projectId,
          durationSamples: acquired.durationSamples,
          sampleRate: 48000,
        });
        envelope.payload.extensions["openchords.youtube"] = {
          videoId,
          title: observation?.title ?? videoId,
          ...(observation?.uploader ? { uploader: observation.uploader } : {}),
        };
        const records = ProjectOwnedRecordsSchema.parse({
          analysisManifests: [],
          exportReceipts: [],
          extensions: {},
          legacyManifestlessAnalysisRevisionIds: [],
          projectRange: {
            sourceId: source.id,
            startSourceSample: 0,
            endSourceSample: acquired.durationSamples,
          },
          sources: [
            {
              ...source,
              snapshots: [acquired],
              metadataObservations: observation ? [observation] : [],
            },
          ],
        });
        signal.throwIfAborted();
        await library.createProject({ envelope, records });
      }
      signal.throwIfAborted();
      await media.connectYouTubeRecording(projectId, videoId, false, recording, signal);
    } finally {
      await captured.recording?.release();
    }
  }
  signal.throwIfAborted();
  const messages: string[] = [];
  if (options.saveOffline) {
    try {
      await media.connectYouTubeRecording(projectId, videoId, true, undefined, signal);
    } catch (error) {
      const reason =
        error instanceof LocalMediaReadLimitError
          ? "over 128 MiB"
          : error instanceof OfflineMediaBlockedError
            ? error.reason.replaceAll("_", " ")
            : "storage unavailable";
      messages.push(`Offline copy not saved (${reason}).`);
    }
  }
  signal.throwIfAborted();
  if (!snapshot?.project.activeView) {
    options.onStage?.("chords");
    options.trace?.("recognizing_chords");
    const analyzed = await recognizeChords(options, projectId, media).catch(() => false);
    signal.throwIfAborted();
    if (!analyzed)
      messages.push("Chord recognition could not finish. Open the link again to retry.");
  }
  options.trace?.("project_ready");
  return { projectId, ...(messages.length ? { songMessage: messages.join(" ") } : {}) };
}
