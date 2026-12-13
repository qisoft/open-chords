import { Dialog } from "@base-ui/react/dialog";
import type {
  LyricsCandidate,
  OpenChordsDesktopApi,
  ProjectSnapshotResponse,
} from "@open-chords/contracts";
import { useEffect, useRef, useState } from "react";

export function songSearchTerms(snapshot: ProjectSnapshotResponse) {
  const song = snapshot.project.extensions["openchords.youtube"];
  if (
    !song ||
    typeof song !== "object" ||
    !("videoId" in song) ||
    typeof song.videoId !== "string" ||
    !/^[A-Za-z0-9_-]{11}$/.test(song.videoId)
  )
    return { videoId: "", query: "" };
  const title =
    "title" in song && typeof song.title === "string" && song.title !== song.videoId
      ? song.title
      : "";
  const uploader = "uploader" in song && typeof song.uploader === "string" ? song.uploader : "";
  const credit = uploader.endsWith(" - Topic") ? null : title.match(/^(.+?)\s+[-–—]\s+(.+)$/u);
  const artist = credit?.[1]?.trim() ?? uploader.replace(/\s+- Topic$/iu, "").trim();
  const track = (credit?.[2] ?? title)
    .trim()
    .replace(
      /\s*[([](?:official\s+)?(?:lyrics?|lyric video|music video|video|audio)[)\]]\s*$/iu,
      "",
    )
    .replace(/\.+$/u, "")
    .trim();
  return { videoId: song.videoId, query: track ? (artist + " " + track).trim().slice(0, 200) : "" };
}

// Keep the exact pre-search snapshot until the user chooses or skips a result.
export function SongLyrics({
  api,
  snapshot,
  onDone,
}: {
  api: OpenChordsDesktopApi;
  snapshot: ProjectSnapshotResponse;
  onDone: () => void;
}) {
  const { videoId, query } = songSearchTerms(snapshot);
  const projectId = snapshot.project.id;
  const [provider, setProvider] = useState<"youtube" | "lrclib">(query ? "lrclib" : "youtube");
  const [candidates, setCandidates] = useState<LyricsCandidate[]>([]);
  const [retry, setRetry] = useState(0);
  const revision = useRef<string | null>(snapshot.projectRevisionId);
  const [status, setStatus] = useState("Searching…");
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState(true);
  const selecting = useRef(false);
  useEffect(() => {
    let current = true;
    async function search() {
      setPending(true);
      setCandidates([]);
      setStatus("Searching…");
      if (retry > 0 || !revision.current) {
        const latest = await api.project.getSnapshot(projectId).catch(() => undefined);
        if (!current) return;
        if (
          !latest ||
          latest.type !== "project.snapshot" ||
          latest.project.id !== projectId ||
          !latest.project.activeView ||
          latest.project.activeView.lyricsDocumentId ||
          latest.project.lyricsDocuments.length
        ) {
          setPending(false);
          setStatus(
            latest?.type === "project.snapshot"
              ? "This project has changed. Continue to the editor to review its lyrics."
              : "Could not reload this project. Search again or continue.",
          );
          return;
        }
        revision.current = latest.projectRevisionId;
      }
      const response = await api.lyrics
        .perform({
          type: "search",
          provider,
          query: provider === "youtube" ? videoId : query,
          projectId,
        })
        .catch(() => undefined);
      if (!current) return;
      const matches = response?.type === "lyrics.result" ? response.candidates : undefined;
      setCandidates(matches ?? []);
      setPending(false);
      if (
        !matches?.length &&
        provider === "lrclib" &&
        videoId &&
        response?.type === "lyrics.result" &&
        !response.offline
      ) {
        setProvider("youtube");
        return;
      }
      setStatus(
        matches?.length
          ? "Choose a recording and language."
          : matches
            ? "No matches. You can paste lyrics in the editor."
            : "Could not reach this provider. Try another source or continue.",
      );
    }
    void Promise.resolve().then(() => (current ? search() : undefined));
    return () => {
      current = false;
      void api.lyrics.perform({ type: "cancel" }).catch(() => undefined);
    };
  }, [api, projectId, provider, query, videoId, retry]);
  async function select(candidate: LyricsCandidate) {
    if (selecting.current || !revision.current) return;
    selecting.current = true;
    // Selecting consumes the entire set of provider IDs, even on a failed download.
    setCandidates([]);
    setSaving(true);
    const response = await api.lyrics
      .perform({
        type: "select",
        projectId,
        expectedProjectRevisionId: revision.current,
        candidateId: candidate.id,
        language: candidate.language,
      })
      .catch(() => undefined);
    if (response?.type === "lyrics.result" && response.projectRevisionId) {
      onDone();
      return;
    }
    revision.current = null;
    selecting.current = false;
    setSaving(false);
    setStatus(
      response?.type === "desktop.error"
        ? response.message
        : "Could not save this track. Search again or continue.",
    );
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !selecting.current) onDone();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="model-packs-backdrop" />
        <Dialog.Popup className="model-packs song-lyrics">
          <header>
            <Dialog.Title>Choose lyrics</Dialog.Title>
            <button type="button" disabled={saving} onClick={onDone}>
              Skip
            </button>
          </header>
          <Dialog.Description>
            {query || videoId} ·{" "}
            {Math.round(snapshot.project.durationSamples / snapshot.project.sampleRate)}s
          </Dialog.Description>
          <button
            type="button"
            disabled={pending || saving || !query}
            aria-pressed={provider === "lrclib"}
            onClick={() => setProvider("lrclib")}
          >
            LRCLIB
          </button>
          <button
            type="button"
            disabled={pending || saving || !videoId}
            aria-pressed={provider === "youtube"}
            onClick={() => setProvider("youtube")}
          >
            YouTube subtitles
          </button>
          {!saving && !pending && !candidates.length && (
            <button type="button" onClick={() => setRetry((count) => count + 1)}>
              Search again
            </button>
          )}
          <output>{saving ? "Saving…" : status}</output>
          <ul aria-label="Lyrics candidates">
            {candidates.map((candidate) => (
              <li key={candidate.id}>
                <button type="button" disabled={saving} onClick={() => void select(candidate)}>
                  {candidate.label} · {candidate.language} ·{" "}
                  {candidate.timingKind === "line" ? "Timed" : "Plain text"}
                </button>
              </li>
            ))}
          </ul>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
