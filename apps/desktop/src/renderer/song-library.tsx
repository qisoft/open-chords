import type { OpenChordsDesktopApi, ProjectListResponse } from "@open-chords/contracts";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Disc3,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { FusionCard } from "./fusion-models.tsx";
import { Brand, timeLabel } from "./song-player.tsx";

type Song = ProjectListResponse["projects"][number];
export type LibraryFilter = { query: string; letter: string; artist: string };
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
function artistGroups(songs: Song[]) {
  const groups = new Map<string, { key: string; name: string; letter: string; songs: Song[] }>();
  for (const song of songs) {
    const artist = song.artist?.normalize().trim().replace(/\s+/gu, " ") ?? "";
    const key = artist ? "artist:" + artist.toLowerCase() : "unknown";
    let group = groups.get(key);
    if (!group) {
      const initial = artist.match(/^\p{L}/u)?.[0]?.toUpperCase() ?? "#";
      group = { key, name: artist || "Unknown artist", letter: initial, songs: [] };
      groups.set(key, group);
    }
    group.songs.push(song);
  }
  for (const group of groups.values())
    group.songs.sort((a, b) => collator.compare(a.title ?? a.projectId, b.title ?? b.projectId));
  return [...groups.values()].sort((a, b) => collator.compare(a.name, b.name));
}

export function SongLibrary({
  filter,
  setFilter,
  api,
  open,
  add,
  refresh,
  tools,
}: {
  filter: LibraryFilter;
  setFilter: (value: LibraryFilter) => void;
  api: OpenChordsDesktopApi;
  open: (id: string) => void;
  add: () => void;
  refresh: (id: string, title: string) => void;
  tools: ReactNode;
}) {
  const [songs, setSongs] = useState<ProjectListResponse["projects"]>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Song>();
  const [deleting, setDeleting] = useState(false);
  const request = useRef(0);
  const groups = useMemo(() => artistGroups(songs ?? []), [songs]);
  const labels = useMemo(() => {
    const titles = new Map<string, string[]>();
    for (const song of songs ?? []) {
      const key = (song.title ?? song.projectId).normalize().toLowerCase();
      const ids = titles.get(key) ?? [];
      ids.push(song.projectId);
      titles.set(key, ids);
    }
    const suffixes = new Map<string, string>();
    for (const ids of titles.values()) {
      if (ids.length < 2) continue;
      let length = 8;
      while (
        length < Math.max(...ids.map((id) => id.length)) &&
        new Set(ids.map((id) => id.slice(-length))).size < ids.length
      )
        length++;
      for (const id of ids) suffixes.set(id, "#" + id.slice(-length));
    }
    return suffixes;
  }, [songs]);
  const letters = [...new Set(groups.map((group) => group.letter))].sort((a, b) =>
    collator.compare(a, b),
  );
  const selected = groups.find((group) => group.key === filter.artist);
  const letter = letters.includes(filter.letter) ? filter.letter : "";
  const query = filter.query.trim().normalize().toLowerCase();
  const results = groups
    .filter((group) => (selected ? group === selected : !letter || group.letter === letter))
    .map((group) => ({
      ...group,
      songs: group.songs.filter(
        (song) =>
          group.name.toLowerCase().includes(query) ||
          (song.title ?? song.projectId).normalize().toLowerCase().includes(query),
      ),
    }))
    .filter((group) => group.songs.length);
  async function remove(song: Song) {
    setDeleting(true);
    setError("");
    try {
      const response = await api.project.deleteSong({
        projectId: song.projectId,
        confirmedProjectId: song.projectId,
        expectedProjectRevisionId: song.projectRevisionId,
      });
      if (response.type === "desktop.error") {
        setError(response.message);
        const refreshed = await api.project.list();
        if (refreshed.type === "project.list") setSongs(refreshed.projects);
      } else {
        request.current++;
        setSongs(response.projects);
        if (!response.projects.length || (selected && selected.songs.length === 1))
          setFilter({ query: "", letter: "", artist: "" });
      }
    } catch {
      setError("Could not verify deletion. Reopen the library to check the song.");
    } finally {
      setPending(undefined);
      setDeleting(false);
    }
  }
  useEffect(() => {
    let current = true;
    const reloadLibrary = async () => {
      const sequence = ++request.current;
      try {
        const response = await api.project.list();
        if (!current || sequence !== request.current) return;
        if (response.type === "desktop.error") setError(response.message);
        else setSongs(response.projects);
      } catch {
        if (current) setError("Could not read the library.");
      }
    };
    void reloadLibrary();
    const unsubscribe = api.project.subscribe(() => void reloadLibrary());
    return () => {
      current = false;
      unsubscribe();
    };
  }, [api]);
  return (
    <main className="song-library">
      <header>
        <Brand />
        {tools}
      </header>
      <section>
        <div className="library-title">
          <h1>Library</h1>
          <button className="add-song" onClick={add}>
            <Plus size={19} />
            Add song
          </button>
        </div>
        <FusionCard /> {error && <p role="alert">{error}</p>}
        {songs?.length === 0 && (
          <button className="blank-library" onClick={add}>
            <span className="disc" />
            <strong>Add your first song</strong>
            <span>Start with a YouTube link or a WAV file</span>
          </button>
        )}
        {!!songs?.length && (
          <>
            <label className="artist-search">
              <Search size={18} />
              <input
                type="search"
                aria-label="Search artists and songs"
                placeholder="Search artists and songs"
                value={filter.query}
                onChange={(event) => setFilter({ ...filter, query: event.target.value })}
              />
            </label>
            {selected ? (
              <button
                className="library-back"
                onClick={() => setFilter({ ...filter, artist: "", query: "" })}
              >
                <ArrowLeft size={17} />
                All artists
              </button>
            ) : (
              <nav className="artist-index" aria-label="Filter by artist initial">
                {["", ...letters].map((initial) => (
                  <button
                    key={initial}
                    aria-pressed={letter === initial}
                    onClick={() => setFilter({ ...filter, letter: initial, artist: "" })}
                  >
                    {initial || "All"}
                  </button>
                ))}
              </nav>
            )}
            {!results.length && (
              <p className="library-note">
                No matching songs.{" "}
                <button onClick={() => setFilter({ query: "", letter: "", artist: "" })}>
                  Clear filters
                </button>
              </p>
            )}
          </>
        )}
        {results.map((group) => (
          <div key={group.key} className="artist-group">
            <h2>
              {selected ? (
                group.name
              ) : (
                <button onClick={() => setFilter({ artist: group.key, letter, query: "" })}>
                  {group.name}
                  <ChevronRight size={18} />
                </button>
              )}
              <small>
                {group.songs.length} {group.songs.length === 1 ? "song" : "songs"}
              </small>
            </h2>
            {group.songs.map((song, index) => (
              <article key={song.projectId}>
                <button
                  className="song-entry"
                  data-project-id={song.projectId}
                  onClick={() => open(song.projectId)}
                >
                  <span className="cover" data-variant={index % 4}>
                    <Disc3 size={34} />
                  </span>
                  <span>
                    <strong>{song.title ?? song.projectId}</strong>
                    <small>
                      {[
                        song.chordsReady ? "Chords" : "Recording",
                        song.hasLyrics ? "Lyrics" : null,
                        labels.get(song.projectId),
                      ]
                        .filter(Boolean)
                        .join("  ·  ")}
                    </small>
                  </span>
                  <time>{timeLabel(song.durationSeconds ?? 0, 1)}</time>
                  <ArrowUpRight size={19} />
                </button>
                {song.compatibility === "writable" && (
                  <button
                    title="Update chords and search for lyrics"
                    aria-label={
                      "Update chords and search for lyrics for " + (song.title ?? song.projectId)
                    }
                    className="analyze-again"
                    onClick={() => refresh(song.projectId, song.title ?? "")}
                  >
                    <RefreshCw size={17} />
                  </button>
                )}
                {song.compatibility === "writable" && (
                  <button
                    className="delete-song"
                    title="Delete song"
                    aria-label={["Delete", song.title ?? song.projectId, labels.get(song.projectId)]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={() => setPending(song)}
                  >
                    <Trash2 size={17} />
                  </button>
                )}
              </article>
            ))}
          </div>
        ))}
        {pending && (
          <dialog
            className="delete-confirm"
            aria-labelledby="delete-title"
            ref={(node) => {
              if (node && !node.open) node.showModal();
            }}
            onCancel={(event) => {
              event.preventDefault();
              if (!deleting) setPending(undefined);
            }}
          >
            <h2 id="delete-title">Delete song?</h2>
            <strong>
              {pending.title ?? pending.projectId} {labels.get(pending.projectId)}
            </strong>
            <p>
              This permanently deletes the song, lyrics, chords, edits, metadata and its offline
              audio. Shared recordings and original files are kept.
            </p>
            <div>
              <button disabled={deleting} onClick={() => setPending(undefined)}>
                Cancel
              </button>
              <button disabled={deleting} onClick={() => void remove(pending)}>
                {deleting ? "Deleting…" : "Delete permanently"}
              </button>
            </div>
          </dialog>
        )}
        {results.length > 0 && (
          <p className="library-note">
            <RefreshCw size={14} /> Update chords from saved audio and search online for lyrics.
            Choose a result to change the current lyrics.
          </p>
        )}
      </section>
    </main>
  );
}
