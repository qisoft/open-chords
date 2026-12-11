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
  const submitting = useRef(false);
  async function openSong() {
    if (submitting.current || !url.trim()) return;
    submitting.current = true;
    setBusy(true);
    setMessage("Importing audio, recognizing chords and looking for lyrics…");
    try {
      const result = await api.youtube.perform({ type: "open_song", url: url.trim() });
      if (result.type === "youtube.result" && result.projectId) {
        setMessage("");
        await onOpenSong(result.projectId, result.songMessage);
      } else {
        setMessage(
          result.type === "youtube.result"
            ? (result.songMessage ?? "Could not open this song.")
            : "Could not import this song from YouTube.",
        );
      }
    } catch {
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
    </form>
  );
}
