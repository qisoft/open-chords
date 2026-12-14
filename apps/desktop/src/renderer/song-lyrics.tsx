import { Dialog } from "@base-ui/react/dialog";
import type {
  LyricsCandidate,
  OpenChordsDesktopApi,
  ProjectSnapshotResponse,
} from "@open-chords/contracts";
import { useEffect, useRef, useState } from "react";

import { songSearchTerms } from "../song-metadata.ts";

// Keep the exact pre-search snapshot until the user chooses or skips a result.
export function SongLyrics({
  api,
  snapshot,
  libraryTitle,
  onDone,
}: {
  api: OpenChordsDesktopApi;
  snapshot: ProjectSnapshotResponse;
  libraryTitle?: string;
  onDone: () => void;
}) {
  const {
    videoId,
    query: initialQuery,
    fallback,
  } = songSearchTerms(snapshot.project.extensions["openchords.youtube"]);
  const [query, setQuery] = useState(initialQuery);
  const [draft, setDraft] = useState(
    initialQuery || (libraryTitle ?? "").replace(/\.wav$/i, "").slice(0, 200),
  );
  const existingLyrics = !!snapshot.project.activeView?.lyricsDocumentId;

  const projectId = snapshot.project.id;
  const [provider, setProvider] = useState<"youtube" | "lrclib">(
    query || !videoId ? "lrclib" : "youtube",
  );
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
      if (provider === "lrclib" && !query) {
        setPending(false);
        setStatus("Check the track and artist, then search LRCLIB.");
        return;
      }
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
          latest.projectRevisionId !== snapshot.projectRevisionId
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
      const lookup = (term: string) =>
        api.lyrics
          .perform({
            type: "search",
            provider,
            query: term,
            projectId,
          })
          .catch(() => undefined);
      let term = provider === "youtube" ? videoId : query;
      let response = await lookup(term);
      if (!current) return;
      if (
        provider === "lrclib" &&
        retry === 0 &&
        fallback &&
        response?.type === "lyrics.result" &&
        !response.offline &&
        response.candidates?.length === 0
      ) {
        term = fallback;
        response = await lookup(term);
        if (!current) return;
      }

      const matches = response?.type === "lyrics.result" ? response.candidates : undefined;
      setCandidates(matches ?? []);
      setPending(false);
      if (
        !matches?.length &&
        provider === "lrclib" &&
        retry === 0 &&
        videoId &&
        response?.type === "lyrics.result" &&
        !response.offline
      ) {
        setProvider("youtube");
        return;
      }
      setStatus(
        matches?.length
          ? provider === "lrclib"
            ? "Results for “" + term + "”. Choose a recording."
            : "Choose a recording and language."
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
  }, [api, projectId, provider, query, videoId, retry, fallback, snapshot.projectRevisionId]);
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
            {Math.round(snapshot.project.durationSamples / snapshot.project.sampleRate)}s · Check
            the artist and song title before choosing a recording.
            {existingLyrics &&
              " Choose a result to switch lyrics and timing. Skip to keep the current version."}
          </Dialog.Description>
          <form
            className="song-lyrics-query"
            onSubmit={(event) => {
              event.preventDefault();
              if (pending || saving || !draft.trim()) return;
              setQuery(draft.trim());
              setProvider("lrclib");
              setRetry((count) => count + 1);
            }}
          >
            <input
              aria-label="Track and artist"
              placeholder="Track and artist"
              maxLength={200}
              disabled={saving}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <button
              type="submit"
              disabled={pending || saving || !draft.trim()}
              aria-pressed={provider === "lrclib"}
            >
              Search LRCLIB
            </button>
          </form>
          <button
            type="button"
            disabled={pending || saving || !videoId}
            aria-pressed={provider === "youtube"}
            onClick={() => setProvider("youtube")}
          >
            YouTube subtitles
          </button>
          {provider === "youtube" && !saving && !pending && !candidates.length && (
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
