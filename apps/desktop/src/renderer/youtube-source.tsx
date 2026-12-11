import type { OpenChordsDesktopApi } from "@open-chords/contracts";
import { useRef, useState } from "react";

export function YouTubeSource({
  api,
  onOpenSong,
}: {
  api: OpenChordsDesktopApi;
  onOpenSong: (id: string, message?: string) => Promise<void>;
}) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [logError, setLogError] = useState(false);
  const submitting = useRef(false);
  async function openSong() {
    if (submitting.current || !url.trim()) return;
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    setLogError(false);
    setMessage("Importing audio, recognizing chords and looking for lyrics…");
    try {
      const result = await api.youtube.perform({ type: "open_song", url: url.trim() });
      if (result.type === "youtube.result" && result.projectId) {
        setMessage("");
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
      setFailed(true);
      setMessage("Could not open the song. Try again.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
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
        Open song
      </button>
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
  );
}
