import {
  sameYouTubeVideo,
  OFFLINE_MEDIA_CACHE_CAPACITY_BYTES,
  OFFLINE_MEDIA_FREE_DISK_RESERVE_BYTES,
  type OpenChordsDesktopApi,
  type ProjectSnapshotResponse,
} from "@open-chords/contracts";
import { ArrowRight } from "lucide-react";
import { useRef, useState } from "react";

import { AnalysisScreen } from "./analysis-screen.tsx";
import { SongLyrics } from "./song-lyrics.tsx";
import { YouTubeControls } from "./youtube-controls.tsx";

export function YouTubeSource({
  api,
  onOpenSong,
  initialUrl = "",
  restoreProjectId,
}: {
  api: OpenChordsDesktopApi;
  initialUrl?: string;
  restoreProjectId?: string;
  onOpenSong: (id: string, message?: string) => Promise<void>;
}) {
  const [url, setInput] = useState(initialUrl);
  const [saveOffline, setSaveOffline] = useState(false);
  const [findLyrics, setFindLyrics] = useState(false);
  const [changedAudio, setChangedAudio] = useState<string>();
  const [lyrics, setLyrics] = useState<{
    snapshot: ProjectSnapshotResponse;
    message?: string | undefined;
  }>();
  const cancelled = useRef(false);
  function setUrl(value: string) {
    setMessage("");
    setFailed(false);
    setLogError(false);
    setChangedAudio(undefined);
    setInput(value);
  }
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [logError, setLogError] = useState(false);
  const submitting = useRef(false);
  async function openSong() {
    if (submitting.current || !url.trim()) return;
    submitting.current = true;
    cancelled.current = false;
    setBusy(true);
    setFailed(false);
    setLogError(false);
    setMessage("");
    try {
      const result = await api.youtube.perform({
        type: "open_song",
        url: url.trim(),
        saveOffline,
        ...(restoreProjectId && initialUrl && sameYouTubeVideo(initialUrl, url.trim())
          ? { restoreProjectId }
          : {}),
        ...(changedAudio ? { confirmChangedAudio: changedAudio } : {}),
      });
      if (cancelled.current) return;
      setChangedAudio(result.type === "youtube.result" ? result.changedAudio : undefined);
      if (result.type === "youtube.result" && result.projectId) {
        setMessage("");
        if (findLyrics) {
          const snapshot = await api.project.getSnapshot(result.projectId).catch(() => undefined);
          if (cancelled.current) return;
          if (
            snapshot?.type === "project.snapshot" &&
            snapshot.project.activeView &&
            !snapshot.project.activeView.lyricsDocumentId &&
            !snapshot.project.lyricsDocuments.length
          ) {
            setLyrics({ snapshot, message: result.songMessage });
            return;
          }
        }
        await onOpenSong(result.projectId, result.songMessage);
      } else {
        setFailed(result.type !== "youtube.result" || result.importLogAvailable === true);
        setMessage(
          result.type === "youtube.result"
            ? (result.songMessage ?? "Could not open this song.")
            : "Could not import this song from YouTube.",
        );
      }
    } catch {
      if (cancelled.current) return;
      setFailed(true);
      setMessage("Could not open the song. Try again.");
    } finally {
      if (cancelled.current) setMessage("Import cancelled.");
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <form
        className="youtube-song-form"
        onSubmit={(event) => {
          event.preventDefault();
          void openSong();
        }}
      >
        <label>
          YouTube video URL
          <input
            type="url"
            required
            maxLength={4096}
            placeholder="https://www.youtube.com/watch?v=…"
            value={url}
            readOnly={busy}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <button className="primary-button" disabled={busy || !url.trim()} type="submit">
          {changedAudio ? "Analyze as new song" : "Open song"}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
        <div className="import-options-row">
          <label>
            <input
              type="checkbox"
              checked={findLyrics}
              disabled={busy}
              onChange={(event) => setFindLyrics(event.target.checked)}
            />{" "}
            Find lyrics on LRCLIB and YouTube
          </label>
          <label>
            <input
              type="checkbox"
              checked={saveOffline}
              disabled={busy}
              onChange={(event) => setSaveOffline(event.target.checked)}
            />{" "}
            Keep audio offline
          </label>
          {!busy && <YouTubeControls api={api} url={url} setUrl={setUrl} />}
        </div>
        {saveOffline && (
          <small>
            Offline cache · {OFFLINE_MEDIA_CACHE_CAPACITY_BYTES / 1024 ** 3} GiB limit ·{" "}
            {OFFLINE_MEDIA_FREE_DISK_RESERVE_BYTES / 1024 ** 3} GiB free space reserved
          </small>
        )}
        {changedAudio && (
          <button type="button" disabled={busy} onClick={() => setUrl("")}>
            Keep original only
          </button>
        )}
        {message && <output>{message}</output>}
        {failed && (
          <button
            type="button"
            onClick={async () => {
              try {
                const result = await api.youtube.perform({ type: "open_import_log" });
                setLogError(result.type !== "youtube.result");
              } catch {
                setLogError(true);
              }
            }}
          >
            Open import log
          </button>
        )}
        {logError && (
          <output>Could not open youtube-import.log in the application’s logs folder.</output>
        )}
      </form>
      {busy && (
        <AnalysisScreen
          api={api}
          onCancel={() => {
            if (cancelled.current) return;
            cancelled.current = true;
            setMessage("Cancelling import…");
            void api.youtube.perform({ type: "cancel_song" }).catch(() => undefined);
          }}
        />
      )}
      {lyrics && (
        <SongLyrics
          api={api}
          snapshot={lyrics.snapshot}
          onDone={() => {
            setLyrics(undefined);
            void onOpenSong(lyrics.snapshot.project.id, lyrics.message);
          }}
        />
      )}
    </>
  );
}
