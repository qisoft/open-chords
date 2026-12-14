import type {
  LyricsCandidate,
  OpenChordsDesktopApi,
  ProjectSnapshotResponse,
} from "@open-chords/contracts";
import { LyricsInputSchema, type LyricsInput } from "@open-chords/domain";
import { Captions, Check, ExternalLink, Search } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { songSearchTerms } from "../song-metadata.ts";

export function LyricsSelection({
  onDirty,
  onSaving,
  timingDirty,
  api,
  snapshot,
  studio = false,
}: {
  onSaving: (saving: boolean) => void;
  timingDirty: boolean;
  onDirty: (dirty: boolean) => void;
  studio?: boolean;
  api: OpenChordsDesktopApi;
  snapshot: ProjectSnapshotResponse;
}) {
  const selected = snapshot.project.lyricsDocuments.find(
    (document) => document.id === snapshot.project.activeView?.lyricsDocumentId,
  );
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [language, setLanguage] = useState("und");
  const [format, setFormat] = useState<LyricsInput["format"]>("text");
  const [dirty, setDirty] = useState(false);
  useLayoutEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  const [pending, setPending] = useState(false);
  const [sending, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState<string>();
  const saving = sending || submitted === snapshot.projectRevisionId;
  const [candidateLanguage, setCandidateLanguage] = useState("");
  const override = candidateLanguage.trim() || "und";
  const validLanguage = (value: string) =>
    LyricsInputSchema.shape.language.safeParse(value).success;
  const needsLanguage = (candidate: LyricsCandidate) =>
    candidate.language === "und" || !validLanguage(candidate.language);
  useLayoutEffect(() => {
    onSaving(saving);
    return () => onSaving(false);
  }, [saving, onSaving]);
  const [status, setStatus] = useState("");
  const [offline, setOffline] = useState<boolean | null>(null);
  const defaults = songSearchTerms(snapshot.project.extensions["openchords.youtube"]);
  const [query, setQuery] = useState(defaults.query);
  const [videoId, setVideoId] = useState(defaults.videoId);
  const searchRevision = useRef(snapshot.projectRevisionId);
  const [candidates, setCandidates] = useState<LyricsCandidate[]>([]);
  const requestVersion = useRef(0);
  useEffect(() => {
    let live = true;
    void api.lyrics
      .perform({ type: "status" })
      .then((result) => {
        if (!live) return undefined;
        if (result.type === "lyrics.result") setOffline(result.offline);
        else setStatus(result.message);
        return undefined;
      })
      .catch(() => {
        if (live) setStatus("Lyrics discovery is unavailable. You can paste local text.");
      });
    return () => {
      live = false;
      void api.lyrics.perform({ type: "cancel" }).catch(() => {});
    };
  }, [api]);
  async function network(action: Parameters<OpenChordsDesktopApi["lyrics"]["perform"]>[0]) {
    if (action.type === "select") setSaving(true);
    const version = ++requestVersion.current;
    if (action.type === "search") searchRevision.current = snapshot.projectRevisionId;
    setPending(true);
    setStatus("Loading lyrics…");
    setCandidates([]);
    try {
      const result = await api.lyrics.perform(action);
      if (version !== requestVersion.current) return;
      if (result.type === "desktop.error") {
        setStatus(result.message);
        return;
      }
      setOffline(result.offline);
      if (result.candidates) {
        setCandidates(result.candidates);
        setStatus(
          result.candidates.length
            ? "Choose a candidate; no text has been saved"
            : "No lyrics found. You can paste your own text.",
        );
      } else if (result.projectRevisionId) {
        if (result.projectRevisionId !== searchRevision.current)
          setSubmitted(searchRevision.current);
        setDirty(false);
        setStatus("Lyrics saved");
        setOpen(false);
        setText("");
      } else setStatus("");
    } catch {
      if (version === requestVersion.current)
        setStatus("Lyrics unavailable. You can paste local text.");
    } finally {
      if (version === requestVersion.current) {
        setPending(false);
        setSaving(false);
      }
    }
  }

  async function save() {
    setSaving(true);
    setStatus("Saving lyrics…");
    try {
      const result = await api.project.addLyrics({
        projectId: snapshot.project.id,
        expectedProjectRevisionId: snapshot.projectRevisionId,
        input: { text, language, format },
      });
      setStatus(result.type === "desktop.error" ? result.message : "Lyrics saved");
      if (result.type !== "desktop.error") {
        if (result.projectRevisionId !== snapshot.projectRevisionId)
          setSubmitted(snapshot.projectRevisionId);
        setDirty(false);
        setText("");
        setOpen(false);
      }
    } catch {
      setStatus("Lyrics could not be saved. Check the text and supplied timing.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="lyrics-selection">
      <button
        className="secondary-button"
        type="button"
        aria-expanded={open}
        disabled={saving}
        onClick={() => {
          requestVersion.current++;
          setCandidates([]);
          setPending(false);
          void api.lyrics.perform({ type: "cancel" }).catch(() => {});
          setOpen(!open);
          if (dirty) return;
          setText(selected?.text ?? "");
          setLanguage(selected?.language ?? "und");
          setFormat("text");
          setStatus("");
        }}
      >
        <Captions size={16} aria-hidden="true" />
        Choose lyrics
      </button>
      <label className="offline-control">
        <input
          type="checkbox"
          checked={offline === true}
          disabled={offline === null || saving}
          onChange={(event) => {
            const value = event.target.checked;
            setOffline(value);
            void network({ type: "set_offline", offline: value });
          }}
        />
        Offline Mode
      </label>
      <output aria-label="Lyrics selection status">{status}</output>
      {open && (
        <fieldset disabled={pending || saving}>
          <legend>Reference Lyrics</legend>
          <p>Paste lyrics or timed text. Saving keeps earlier versions.</p>
          <label>
            Lyrics text
            <textarea
              maxLength={64000}
              value={text}
              onFocus={(event) => event.currentTarget.scrollIntoView({ block: "nearest" })}
              onChange={(event) => {
                setDirty(true);
                setText(event.target.value);
              }}
            />
          </label>
          <label>
            Lyrics language
            <input
              maxLength={35}
              placeholder="Unspecified"
              value={language === "und" ? "" : language}
              onChange={(event) => {
                setDirty(true);
                setLanguage(event.target.value || "und");
              }}
            />
          </label>
          <label>
            Lyrics format
            <select
              value={format}
              onChange={(event) => {
                setDirty(true);
                setFormat(LyricsInputSchema.shape.format.parse(event.target.value));
              }}
            >
              <option value="text">Plain text</option>
              <option value="lrc">LRC</option>
              <option value="vtt">WebVTT</option>
              <option value="srt">SRT</option>
            </select>
          </label>
          {!validLanguage(language) && (
            <p role="alert">Use a language code like en or ru, or leave the language blank.</p>
          )}
          <p>Use LRC or WebVTT to include timestamps.</p>
          <button
            className="primary-button"
            type="button"
            disabled={timingDirty || !text.trim() || !validLanguage(language)}
            onClick={() => void save()}
          >
            <Check size={16} aria-hidden="true" />
            Save new Lyrics Document
          </button>
          {timingDirty && <p>Save or reset the timing draft before replacing lyrics.</p>}
          {dirty && (
            <button
              type="button"
              onClick={() => {
                setText(selected?.text ?? "");
                setLanguage(selected?.language ?? "und");
                setFormat("text");
                setDirty(false);
              }}
            >
              Discard lyrics draft
            </button>
          )}
          <details open={!studio}>
            <summary>Search for lyrics or subtitles</summary>
            <div className="lyrics-search">
              <label>
                Track and artist
                <input
                  maxLength={200}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <button
                type="button"
                disabled={offline !== false || !query.trim()}
                onClick={() =>
                  void network({
                    type: "search",
                    provider: "lrclib",
                    query,
                    projectId: snapshot.project.id,
                  })
                }
              >
                <Search size={16} aria-hidden="true" />
                Search LRCLIB
              </button>
              <button
                type="button"
                disabled={offline !== false || !query.trim()}
                onClick={() => void network({ type: "open_genius", query })}
              >
                <ExternalLink size={16} aria-hidden="true" />
                Open Genius search
              </button>
              <p>Genius opens in your browser for metadata and links only.</p>
              <label>
                YouTube video ID
                <input
                  maxLength={11}
                  value={videoId}
                  onChange={(event) => setVideoId(event.target.value)}
                />
              </label>
              <button
                type="button"
                disabled={offline !== false || !/^[A-Za-z0-9_-]{11}$/.test(videoId)}
                onClick={() =>
                  void network({
                    type: "search",
                    provider: "youtube",
                    query: videoId,
                    projectId: snapshot.project.id,
                  })
                }
              >
                Find subtitle tracks
              </button>
            </div>
          </details>
          {candidates.some(needsLanguage) && (
            <label>
              Language for results without a language tag
              <input
                maxLength={35}
                placeholder="Auto-detect"
                value={candidateLanguage}
                aria-invalid={!validLanguage(override)}
                onChange={(event) => setCandidateLanguage(event.target.value)}
              />
              {!validLanguage(override) && (
                <span role="alert">
                  Use a language code like en or ru, or leave blank for auto-detection.
                </span>
              )}
            </label>
          )}
          {candidates.length > 0 && (
            <ul aria-label="Lyrics candidates">
              {candidates.map((candidate) => (
                <li key={candidate.id}>
                  <span>
                    {candidate.label} · {candidate.language} · {candidate.timingKind}
                  </span>
                  <button
                    type="button"
                    disabled={
                      dirty || timingDirty || (needsLanguage(candidate) && !validLanguage(override))
                    }
                    onClick={() =>
                      void network({
                        type: "select",
                        candidateId: candidate.id,
                        projectId: snapshot.project.id,
                        expectedProjectRevisionId: searchRevision.current,
                        language: needsLanguage(candidate) ? override : candidate.language,
                      })
                    }
                  >
                    Use {candidate.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </fieldset>
      )}
      {selected && (
        <p className="lyrics-provenance">
          {selected.provenance.provider} ·{" "}
          {selected.language === "und" ? "Language unknown" : selected.language} ·{" "}
          {selected.suppliedTimingKind}
          {selected.attribution.length > 0 ? ` · ${selected.attribution.join(" · ")}` : ""}
          {selected.notices.length > 0 ? ` · ${selected.notices.join(" · ")}` : ""}
        </p>
      )}
    </div>
  );
}
