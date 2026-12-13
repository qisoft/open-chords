import type { OpenChordsDesktopApi, ProjectListResponse } from "@open-chords/contracts";
import { ArrowUpRight, Disc3, Plus, RefreshCw } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { FusionCard } from "./fusion-models.tsx";
import { Brand, timeLabel } from "./song-player.tsx";

export function SongLibrary({
  api,
  open,
  add,
  analyze,
  tools,
}: {
  api: OpenChordsDesktopApi;
  open: (id: string) => void;
  add: () => void;
  analyze: (id: string) => void;
  tools: ReactNode;
}) {
  const [songs, setSongs] = useState<ProjectListResponse["projects"]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const refresh = async () => {
      try {
        const response = await api.project.list();
        if (!current) return;
        if (response.type === "desktop.error") setError(response.message);
        else setSongs(response.projects);
      } catch {
        if (current) setError("Could not read the library.");
      }
    };
    void refresh();
    const unsubscribe = api.project.subscribe(() => void refresh());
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
        {songs?.map((song, index) => (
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
                  {[song.chordsReady ? "Chords" : "Recording", song.hasLyrics ? "Lyrics" : null]
                    .filter(Boolean)
                    .join("  ·  ")}
                </small>
              </span>
              <time>{timeLabel(song.durationSeconds ?? 0, 1)}</time>
              <ArrowUpRight size={19} />
            </button>
            {song.compatibility === "writable" && (
              <button
                title="Analyze chords from saved audio"
                aria-label={"Analyze chords for " + (song.title ?? song.projectId)}
                className="analyze-again"
                onClick={() => analyze(song.projectId)}
              >
                <RefreshCw size={17} />
              </button>
            )}
          </article>
        ))}
        {songs && songs.length > 0 && (
          <p className="library-note">
            <RefreshCw size={14} /> Update chords from saved audio. Opening a song uses the saved
            analysis.
          </p>
        )}
      </section>
    </main>
  );
}
