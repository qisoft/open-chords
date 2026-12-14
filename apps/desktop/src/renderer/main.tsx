import type { ProjectSnapshotResponse } from "@open-chords/contracts";
import { ArrowLeft, ChevronDown, Settings2 } from "lucide-react";
import { StrictMode, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import { AnalysisScreen } from "./analysis-screen.tsx";
import { useArchiveImport } from "./archive-import.ts";

import "./styles.css";
import { createCommittedProjectStore } from "./committed-project-store.ts";
import { FusionProvider, KaraokeModels } from "./fusion-models.tsx";
import { ImportArchive, ImportArchiveOptions } from "./import-archive.tsx";
import { ManualUpdates } from "./manual-updates.tsx";
import { ModelPacks } from "./model-packs.tsx";
import { ProjectRecovery } from "./project-recovery.tsx";
import { SongLibrary } from "./song-library.tsx";
import { SongLyrics } from "./song-lyrics.tsx";
import { EmptyWorkspace, ProjectWorkspace } from "./workspace.tsx";
import { YouTubeSource } from "./youtube-source.tsx";

const root = document.querySelector<HTMLElement>("#root");

if (root === null) {
  throw new Error("Renderer root is missing");
}

const api = window.openChords;
const projectStore = api === undefined ? null : createCommittedProjectStore(api.project);
const subscribeCommitted = (listener: () => void) =>
  projectStore?.subscribe(listener) ?? emptySubscribe();
const getCommittedSnapshot = () => projectStore?.getSnapshot() ?? unavailable;

function App() {
  const committed = useSyncExternalStore(subscribeCommitted, getCommittedSnapshot);
  const [busy, setBusy] = useState(false);
  const choosingLocal = useRef(false);
  const localEpoch = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [libraryFilter, setLibraryFilter] = useState({ query: "", letter: "", artist: "" });
  const [page, setPage] = useState<"library" | "add" | "player">("library");
  const [analyzing, setAnalyzing] = useState(false);
  const draftOpen = useRef(false);
  const [pendingSong, setPendingSong] = useState<{
    id: string;
    message: string | undefined;
  } | null>(null);
  const switchSong = async (id: string, message?: string) => {
    localEpoch.current++;
    setPendingSong(null);
    setError(message ?? null);
    setPage("player");
    await projectStore?.open(id);
  };
  const openSong = async (id: string, message?: string) => {
    if (draftOpen.current) {
      setPendingSong({ id, message });
      return;
    }
    await switchSong(id, message);
  };
  const archiveImport = useArchiveImport(api, openSong);
  const analysisEpoch = useRef(0);
  const [lyricsRefresh, setLyricsRefresh] = useState<{
    snapshot: ProjectSnapshotResponse;
    message: string | undefined;
    title: string;
  }>();
  const analyze = async (id: string, refresh?: { title: string }) => {
    if (!api || analyzing || draftOpen.current) return;
    const epoch = ++analysisEpoch.current;
    setAnalyzing(true);
    try {
      const response = await api.youtube
        .perform({ type: "analyze_song", projectId: id })
        .catch(() => undefined);
      if (epoch !== analysisEpoch.current) return;
      const message =
        response?.type === "youtube.result" ? response.songMessage : "Audio analysis failed.";
      if (refresh && !(response?.type === "youtube.result" && response.offline)) {
        // Analysis may have published a new revision. Bind the choice to that revision.
        const snapshot = await api.project.getSnapshot(id).catch(() => undefined);
        if (epoch !== analysisEpoch.current) return;
        if (
          snapshot?.type === "project.snapshot" &&
          snapshot.project.id === id &&
          snapshot.project.activeView &&
          snapshot.compatibility !== "read_only"
        ) {
          setLyricsRefresh({ snapshot, message, title: refresh.title });
          return;
        }
      }
      await openSong(id, message);
    } finally {
      if (epoch === analysisEpoch.current) setAnalyzing(false);
    }
  };
  const importTool = (
    <ImportArchive
      message={archiveImport.message}
      onImport={() => void archiveImport.run()}
      pending={archiveImport.pending}
    />
  );

  const importOptions = (
    <ImportArchiveOptions
      adoptOfflineMedia={archiveImport.adoptOfflineMedia}
      onAdoptOfflineMediaChange={archiveImport.setAdoptOfflineMedia}
      pending={archiveImport.pending}
    />
  );

  const chooseLocalRecording = async () => {
    if (
      choosingLocal.current ||
      committed.kind === "loading" ||
      api === undefined ||
      projectStore === null
    )
      return;
    const epoch = ++localEpoch.current;
    choosingLocal.current = true;
    setBusy(true);
    setError(null);
    try {
      const selected = await api.media.pickLocalFile();
      if (epoch !== localEpoch.current) return;
      if (selected.type === "desktop.error") throw new Error(selected.message);
      if (selected.type === "media.selection_cancelled") return;
      const created = await api.media.createProject({
        capabilityId: selected.capabilityId,
        endSourceSample: selected.durationSamples,
        startSourceSample: 0,
      });
      if (epoch !== localEpoch.current) return;
      if (created.type === "desktop.error") throw new Error(created.message);
      await analyze(created.projectId);
    } catch (cause) {
      if (epoch === localEpoch.current)
        setError(cause instanceof Error ? cause.message : "Could not create the Project");
    } finally {
      choosingLocal.current = false;
      setBusy(false);
    }
  };

  if (api === undefined || projectStore === null) {
    return (
      <EmptyWorkspace
        busy={false}
        error="Desktop capabilities are unavailable"
        onChoose={() => undefined}
      />
    );
  }
  const home = () => {
    localEpoch.current++;
    setPage("library");
    setError(null);
  };
  const tools = (
    <details className="start-settings">
      <summary>
        <Settings2 size={16} aria-hidden="true" />
        Settings
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <div>
        {importOptions}
        <ProjectRecovery api={api} onOpen={openSong} />
        <ManualUpdates api={api} />
        <KaraokeModels />
        <ModelPacks api={api} />
      </div>
    </details>
  );
  if (analyzing)
    return (
      <AnalysisScreen
        api={api}
        local
        onCancel={() => {
          analysisEpoch.current++;
          void api.youtube.perform({ type: "cancel_song" }).catch(() => undefined);
          setAnalyzing(false);
        }}
      />
    );
  if (lyricsRefresh)
    return (
      <SongLyrics
        api={api}
        snapshot={lyricsRefresh.snapshot}
        libraryTitle={lyricsRefresh.title}
        onDone={() => {
          setLyricsRefresh(undefined);
          void openSong(lyricsRefresh.snapshot.project.id, lyricsRefresh.message);
        }}
      />
    );
  if (page === "library")
    return (
      <SongLibrary
        filter={libraryFilter}
        setFilter={setLibraryFilter}
        api={api}
        open={(id) => void openSong(id)}
        refresh={(id, title) => void analyze(id, { title })}
        add={() => setPage("add")}
        tools={tools}
      />
    );
  if (page === "player" && committed.kind === "loading")
    return <main className="empty-workspace">Loading recording…</main>;
  if (page === "player" && committed.kind === "ready")
    return (
      <>
        {error && <p role="alert">{error}</p>}
        {pendingSong && (
          <dialog
            aria-label="Discard unsaved edits?"
            ref={(node) => {
              if (node && !node.open) node.showModal();
            }}
            onCancel={() => setPendingSong(null)}
          >
            <h2>Open another project?</h2>
            <p>
              Opening it will discard unsaved edits. The other project is saved in your library.
            </p>
            <button onClick={() => setPendingSong(null)}>Keep editing</button>
            <button onClick={() => void switchSong(pendingSong.id, pendingSong.message)}>
              Discard changes and open
            </button>
          </dialog>
        )}
        <ProjectWorkspace
          draftOpen={draftOpen}
          api={api}
          key={committed.snapshot.project.id}
          libraryTools={
            <>
              {importTool}
              {importOptions}
              <ProjectRecovery api={api} onOpen={openSong} />
              <ManualUpdates api={api} />
              <KaraokeModels />
            </>
          }
          onLibrary={home}
          onOpenSong={openSong}
          snapshot={committed.snapshot}
        />
      </>
    );
  return (
    <EmptyWorkspace
      busy={busy || committed.kind === "loading"}
      error={committed.kind === "error" ? committed.message : error}
      onChoose={() => void chooseLocalRecording()}
      youtube={<YouTubeSource api={api} onOpenSong={openSong} />}
    >
      {importTool}
      {tools}
      <button className="library-back" onClick={home}>
        <ArrowLeft size={16} aria-hidden="true" />
        Library
      </button>
    </EmptyWorkspace>
  );
}

createRoot(root).render(
  <StrictMode>
    <FusionProvider>
      <App />
    </FusionProvider>
  </StrictMode>,
);

const emptySubscribe = () => () => undefined;
const unavailable = { kind: "idle" as const };
