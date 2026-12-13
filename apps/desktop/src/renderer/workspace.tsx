import { Button } from "@base-ui/react/button";
import { Tooltip } from "@base-ui/react/tooltip";
import type {
  MediaPlaybackResponse,
  OpenChordsDesktopApi,
  ProjectSnapshotResponse,
} from "@open-chords/contracts";
import {
  getPracticeState,
  practiceNavigation,
  resolvePracticeLoop,
  type PracticeAction,
} from "@open-chords/domain";
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Disc3,
  Settings2,
  AudioLines,
  Guitar,
  Captions,
  Timer,
  FolderOpen,
  Pause,
  Play,
  Repeat2,
  RotateCcw,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { ChordEditor } from "./chord-editor.tsx";
import { ExportProject } from "./export-project.tsx";
import { LyricsSelection } from "./lyrics-selection.tsx";
import { LyricsTiming } from "./lyrics-timing.tsx";
import { LyricsViewport } from "./lyrics-viewport.tsx";
import { ModelPacks } from "./model-packs.tsx";
import { createPlaybackClock, type PlaybackClock } from "./playback-clock.ts";
import { speedSteps } from "./player-shortcuts.tsx";
import { usePracticeAudio } from "./practice-audio.ts";
import { PracticeControls } from "./practice-controls.tsx";
import { Brand, SongPlayer } from "./song-player.tsx";
import { TimelineSurface } from "./timeline-surface.tsx";
import { useKaraokeTiming } from "./use-karaoke-timing.ts";
/* oxlint-disable jsx-a11y/media-has-caption -- This hidden local-recording transport has its optional reference lyrics in the visible Lyrics viewport; no transcript is fabricated. */
import { WordSync } from "./word-sync.tsx";
import { buildWorkspaceContent } from "./workspace-content.ts";
import { continueLoopAtBoundary, requestProjectPlayback } from "./workspace-playback.ts";
import {
  buildWorkspaceTimeline,
  reconcileWorkspaceRegionState,
  shouldRestoreRegionFocus,
  type WorkspaceTimelineRegion,
} from "./workspace-timeline.ts";
import { YouTubeSource } from "./youtube-source.tsx";

export function ProjectWorkspace({
  draftOpen,
  api,
  libraryTools,
  onLibrary,
  onOpenSong,
  snapshot,
}: {
  api: OpenChordsDesktopApi;
  draftOpen: { current: boolean };
  libraryTools?: ReactNode;
  snapshot: ProjectSnapshotResponse;
  onLibrary: () => void;
  onOpenSong: (id: string, message?: string) => Promise<void>;
}) {
  const song = snapshot.project.extensions["openchords.youtube"];
  const sourceUrl =
    song &&
    typeof song === "object" &&
    "videoId" in song &&
    typeof song.videoId === "string" &&
    /^[A-Za-z0-9_-]{11}$/.test(song.videoId)
      ? "https://youtu.be/" + song.videoId
      : "";
  const songTitle =
    song && typeof song === "object" && "title" in song && typeof song.title === "string"
      ? song.title
      : null;
  const timeline = useMemo(() => buildWorkspaceTimeline(snapshot.project), [snapshot.project]);
  const content = useMemo(() => buildWorkspaceContent(snapshot.project), [snapshot.project]);
  const [playback, setPlayback] = useState<MediaPlaybackResponse | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [clock, setClock] = useState<PlaybackClock | null>(null);
  const [selectedRegionId, setSelectedRegionId] = useState(timeline.regions[0]?.id ?? null);
  const [loopEnd, setLoopEnd] = useState<{ first: string; last: string } | null>(null);
  const practice = useMemo(() => getPracticeState(snapshot.project), [snapshot.project]);
  const loop = useMemo(() => resolvePracticeLoop(snapshot.project), [snapshot.project]);
  const loopRegionId = practice.loop?.firstBarId ?? null;
  const dirtyEditors = useRef(new Set<string>());
  const trackDraft = useCallback(
    (area: string, dirty: boolean) => {
      if (dirty) dirtyEditors.current.add(area);
      else dirtyEditors.current.delete(area);
      draftOpen.current = dirtyEditors.current.size > 0;
    },
    [draftOpen],
  );
  const setDraftOpen = useCallback((dirty: boolean) => trackDraft("chords", dirty), [trackDraft]);
  const setLyricsDirty = useCallback((dirty: boolean) => trackDraft("lyrics", dirty), [trackDraft]);
  const [timingDirty, setTimingDraft] = useState(false);
  const [savingLyrics, setSavingLyrics] = useState(false);
  const setTimingDirty = useCallback(
    (dirty: boolean) => {
      setTimingDraft(dirty);
      trackDraft("timing", dirty);
    },
    [trackDraft],
  );
  const [timingOpen, setTimingOpen] = useState(false);
  const [leaving, setLeaving] = useState<"library" | "player" | null>(null);
  const leaveEditor = (target: "library" | "player") => {
    if (draftOpen.current && !leaving) {
      setLeaving(target);
      return;
    }
    setLeaving(null);
    if (target === "library") onLibrary();
    else setEditing(false);
  };
  const [savingPractice, setPracticePending] = useState(false);
  const [replacedRevision, setReplacedRevision] = useState<string>();
  // A commit acknowledgement can precede the refreshed project snapshot.
  const practicePending = savingPractice || replacedRevision === snapshot.projectRevisionId;
  const settingsDisabled = practicePending || snapshot.compatibility === "read_only";
  const [practiceMessage, setPracticeMessage] = useState("");
  const changePractice = async (action: PracticeAction) => {
    if (settingsDisabled) return;
    setPracticePending(true);
    setPracticeMessage("Saving practice…");
    try {
      const response = await api.project.changePractice({
        projectId: snapshot.project.id,
        expectedProjectRevisionId: snapshot.projectRevisionId,
        action,
      });
      if (
        response.type === "project.practice_changed" &&
        response.projectRevisionId !== snapshot.projectRevisionId
      )
        setReplacedRevision(snapshot.projectRevisionId);
      setPracticeMessage(response.type === "desktop.error" ? response.message : "Practice saved");
    } catch {
      setPracticeMessage("Practice could not be saved. Try again.");
    } finally {
      setPracticePending(false);
    }
  };
  const audioRef = useRef<HTMLAudioElement>(null);
  const [volume, updateVolume] = useState(1);
  const lastVolume = useRef(1);
  const setVolume = (value: number) => {
    if (value > 0) lastVolume.current = value;
    updateVolume(value);
  };
  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume]);
  const practiceAudio = usePracticeAudio(
    snapshot.project,
    snapshot.projectRevisionId,
    audioRef,
    clock,
    volume,
  );
  const regionElements = useRef(new Map<string, HTMLButtonElement>());
  const timelineOwnedFocus = useRef(false);
  const regionState = reconcileWorkspaceRegionState(timeline.regions, {
    loopRegionId,
    selectedRegionId,
  });

  useEffect(() => {
    document.title = `${songTitle ?? `${snapshot.project.id} · Local Project`} · Open Chords`;
    return () => {
      document.title = "Open Chords";
    };
  }, [snapshot.project.id, songTitle]);

  useEffect(() => {
    if (regionState.selectedRegionId !== selectedRegionId) {
      setSelectedRegionId(regionState.selectedRegionId);
      if (
        regionState.selectedRegionId !== null &&
        shouldRestoreRegionFocus(
          timelineOwnedFocus.current,
          selectedRegionId,
          regionState.selectedRegionId,
        )
      ) {
        regionElements.current.get(regionState.selectedRegionId)?.focus();
      }
    }
  }, [loopRegionId, regionState.loopRegionId, regionState.selectedRegionId, selectedRegionId]);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio === null) return undefined;
    audio.preload = "auto";
    return () => {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    };
  }, []);

  useEffect(() => {
    let current = true;
    void requestProjectPlayback(api.media, snapshot.project.id).then((result) => {
      if (!current) return undefined;
      if (result.kind === "error") {
        setPlaybackError(result.message);
        return undefined;
      }
      const { response } = result;
      if (response.type === "desktop.error") {
        setPlaybackError(response.message);
        return undefined;
      }
      setPlayback(response);
      if (response.type === "media.source_unavailable") {
        setPlaybackError(
          sourceUrl
            ? "Use Open song to restore audio from YouTube. Saved chords and lyrics stay in the Library."
            : "The verified Source is unavailable. Relink it to enable playback.",
        );
      }
      return undefined;
    });
    return () => {
      current = false;
    };
  }, [api, snapshot.project.id, sourceUrl]);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio === null) return undefined;
    const ready = playback?.type === "media.playback_ready" ? playback : null;
    if (ready !== null) {
      audio.src = ready.playbackUrl;
      audio.currentTime = ready.startSourceSample / ready.sampleRate;
    }
    const nextClock = createPlaybackClock({
      cancelFrame: (id) => cancelAnimationFrame(id),
      durationSamples: snapshot.project.durationSamples,
      requestFrame: (callback) => requestAnimationFrame(callback),
      sampleRate: snapshot.project.sampleRate,
      source: audio,
      startSourceSample: ready?.startSourceSample ?? 0,
    });
    setClock(nextClock);
    return () => {
      nextClock.dispose();
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      setClock(null);
    };
  }, [playback, snapshot.project.durationSamples, snapshot.project.sampleRate]);

  useEffect(() => {
    if (clock === null || timingOpen) return undefined;
    let current = true;
    let wasPlaying = clock.getSnapshot().playing;
    const unsubscribe = clock.subscribe(() => {
      const { playing, positionSamples } = clock.getSnapshot();
      const reachedMediaEnd = wasPlaying && audioRef.current?.ended === true;
      wasPlaying = playing;
      if (loop !== null && (playing || reachedMediaEnd) && positionSamples >= loop.endSample) {
        const audio = audioRef.current;
        if (audio === null) {
          clock.seek(loop.startSample);
          return;
        }
        void continueLoopAtBoundary(audio, loop.startSample, (nextPositionSamples) =>
          clock.seek(nextPositionSamples),
        ).then((message) => {
          if (current && message !== null) setPlaybackError(message);
          return undefined;
        });
        return;
      }
      if (loop === null && playing && positionSamples >= timeline.durationSamples) {
        audioRef.current?.pause();
      }
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, [clock, loop, timeline.durationSamples, timingOpen]);

  useEffect(() => {
    if (audioRef.current !== null) {
      audioRef.current.preservesPitch = true;
      audioRef.current.playbackRate = practice.speed;
    }
  }, [practice.speed, playback]);

  const selectedRegion = timeline.regions.find(({ id }) => id === regionState.selectedRegionId);
  const readyPlayback = playback?.type === "media.playback_ready" ? playback : null;
  const archiveNotice =
    readyPlayback?.offlineVerification === "archive_attested"
      ? "Playing archived audio. Original recording not verified."
      : "";

  const selectRegion = (region: WorkspaceTimelineRegion) => {
    practiceAudio.cancel();
    setSelectedRegionId(region.id);
    clock?.seek(region.startSample);
  };

  const selectAdjacent = (direction: -1 | 1) => {
    const current = timeline.regions.findIndex(({ id }) => id === regionState.selectedRegionId);
    const next =
      timeline.regions[Math.max(0, Math.min(timeline.regions.length - 1, current + direction))];
    if (next !== undefined) {
      selectRegion(next);
      regionElements.current.get(next.id)?.focus();
    }
  };

  const [editing, setEditing] = useState(songTitle === null);
  const togglePlayback = () => practiceAudio.toggle();
  const navigate = (kind: "chord" | "bar", direction: -1 | 1) => {
    practiceAudio.cancel();
    clock?.seek(
      practiceNavigation(snapshot.project, clock.getSnapshot().positionSamples, kind, direction),
    );
  };

  useEffect(() => {
    if (!editing) return undefined;
    const handle = (event: globalThis.KeyboardEvent) => {
      if (
        event.code !== "Space" ||
        event.repeat ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (event.target instanceof Element &&
          event.target.closest(
            "button, input, select, textarea, [contenteditable=true], [role=dialog], [role=alertdialog]",
          ))
      )
        return;
      event.preventDefault();
      if (readyPlayback !== null && !practicePending) void practiceAudio.toggle();
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, [editing, practiceAudio, practicePending, readyPlayback]);

  const play = (
    <PlaybackButton
      clock={clock}
      disabled={practicePending || readyPlayback === null || clock === null}
      counting={practiceAudio.counting}
      onToggle={() => void togglePlayback()}
    />
  );
  const speed = (
    <select
      aria-label="Playback speed"
      value={practice.speed}
      disabled={settingsDisabled}
      onChange={(event) =>
        void changePractice({ type: "settings", speed: Number(event.target.value) })
      }
    >
      {speedSteps.map((rate) => (
        <option key={rate} value={rate}>
          {rate}×
        </option>
      ))}
    </select>
  );
  const listening = !editing;
  const timing = useKaraokeTiming(api, snapshot, content, listening && !!readyPlayback);
  const [lineCue, setLineCue] = useState<{ id: string; documentId: string | null | undefined }>();
  const [panel, setPanel] = useState("Practice");
  return (
    <main
      className={listening ? "workspace listening" : songTitle ? "workspace studio" : "workspace"}
      tabIndex={-1}
      aria-labelledby="workspace-heading"
      onFocusCapture={(event) => {
        timelineOwnedFocus.current =
          event.target instanceof Element && event.target.matches(".timeline-region");
      }}
      onPointerDownCapture={(event) => {
        timelineOwnedFocus.current =
          event.target instanceof Element && event.target.closest(".timeline-region") !== null;
      }}
    >
      <audio ref={audioRef} hidden aria-hidden="true" />
      {listening ? (
        <SongPlayer
          playback={readyPlayback}
          onLibrary={onLibrary}
          title={songTitle ?? "Local recording"}
          timeline={timeline}
          content={timing.playback}
          timingState={timing.state}
          retryTiming={timing.retry}
          rate={snapshot.project.sampleRate}
          clock={readyPlayback ? clock : null}
          play={play}
          speed={speed}
          instrument={practice.instrument}
          togglePlayback={() => {
            if (readyPlayback && clock) void togglePlayback();
          }}
          seekBy={(seconds) => {
            practiceAudio.cancel();
            if (clock)
              clock.seek(
                clock.getSnapshot().positionSamples + seconds * snapshot.project.sampleRate,
              );
          }}
          stepSpeed={(direction) => {
            const next = speedSteps[speedSteps.indexOf(practice.speed) + direction];
            if (next !== undefined) void changePractice({ type: "settings", speed: next });
          }}
          simple={snapshot.project.activeView?.presentation.beginnerView ?? false}
          simplify={(beginnerView) => void changePractice({ type: "settings", beginnerView })}
          transpose={snapshot.project.activeView?.presentation.transposeSemitones ?? null}
          pending={settingsDisabled}
          shift={(transposeSemitones) =>
            void changePractice({ type: "settings", transposeSemitones })
          }
          volume={volume}
          setVolume={setVolume}
          mute={() => setVolume(volume ? 0 : lastVolume.current)}
          wordTools={
            content.lines.length > 0 && (
              <WordSync
                onOpenChange={(value) => {
                  if (value) practiceAudio.cancel();
                  setTimingOpen(value);
                }}
                timingState={timing.state}
                retryTiming={timing.retry}
                api={api}
                snapshot={snapshot}
                clock={readyPlayback ? clock : null}
                audio={audioRef}
                lines={content.lines}
              />
            )
          }
          edit={() => setEditing(true)}
          navigate={(direction) => navigate("chord", direction)}
          source={
            <YouTubeSource
              api={api}
              initialUrl={
                playback?.type === "media.source_unavailable" || archiveNotice ? sourceUrl : ""
              }
              restoreProjectId={snapshot.project.id}
              onOpenSong={onOpenSong}
            />
          }
          message={
            playbackError ??
            (practiceMessage && practiceMessage !== "Practice saved"
              ? practiceMessage
              : practiceAudio.status || archiveNotice)
          }
        />
      ) : (
        <>
          {leaving && (
            <dialog
              ref={(node) => {
                if (node && !node.open) node.showModal();
              }}
              onCancel={() => setLeaving(null)}
              aria-label="Discard unsaved edits?"
            >
              <h2>Discard unsaved edits?</h2>
              <p>Leaving the editor will discard your unsaved changes.</p>
              <button onClick={() => setLeaving(null)}>Keep editing</button>
              <button onClick={() => leaveEditor(leaving)}>Discard changes</button>
            </dialog>
          )}
          <header className="workspace-header">
            <button onClick={() => leaveEditor("library")}>
              <ArrowLeft size={16} aria-hidden="true" />
              Library
            </button>
            <button className="primary-button" onClick={() => leaveEditor("player")}>
              <Disc3 size={16} aria-hidden="true" />
              {songTitle ? "Back to song" : "Song player"}
            </button>
            <div>
              <p className="eyebrow">Open Chords</p>
              <h1 id="workspace-heading">{songTitle ?? "Local Project"}</h1>
              {!songTitle && <p className="project-identity">{snapshot.project.id}</p>}
            </div>
            <div className="project-facts">
              <span>{formatDuration(timeline.durationSamples, snapshot.project.sampleRate)}</span>
              <span>{snapshot.project.sampleRate.toLocaleString("en-US")} Hz</span>
              <span>
                {snapshot.project.activeView === null ? "Awaiting analysis" : "Analysis ready"}
              </span>
            </div>
            <ExportProject api={api} snapshot={snapshot} />
            {songTitle ? (
              <details className="editor-settings">
                <summary>
                  <Settings2 size={16} aria-hidden="true" />
                  Library & settings
                  <ChevronDown size={16} aria-hidden="true" />
                </summary>
                <div>
                  {libraryTools}
                  <ModelPacks api={api} />
                  {(playback?.type === "media.source_unavailable" || archiveNotice) &&
                    sourceUrl && (
                      <YouTubeSource
                        api={api}
                        initialUrl={sourceUrl}
                        restoreProjectId={snapshot.project.id}
                        onOpenSong={onOpenSong}
                      />
                    )}
                </div>
              </details>
            ) : (
              <>
                {libraryTools}
                <ModelPacks api={api} />
                <YouTubeSource api={api} onOpenSong={onOpenSong} />
              </>
            )}
          </header>

          <section className="timeline-section" aria-labelledby="timeline-heading">
            <div className="section-heading">
              <div>
                <p className="eyebrow">Project Time</p>
                <h2 id="timeline-heading">Musical timeline</h2>
              </div>
              <div className="timeline-legend">
                <span>
                  <i className="selection-key" />
                  Selected
                </span>
                <span>
                  <i className="loop-key" />
                  Loop
                </span>
              </div>
            </div>
            <TimelineSurface
              autoscroll={practice.autoscroll}
              onSeek={practiceAudio.cancel}
              clock={clock}
              timeline={timeline}
              sampleRate={snapshot.project.sampleRate}
            >
              {timeline.regions.map((region) => (
                <button
                  aria-label={`${region.label}. ${region.chordLabels.length === 0 ? "No chord assertions" : `Chords: ${region.chordLabels.join(", ")}`}`}
                  aria-pressed={regionState.selectedRegionId === region.id}
                  className="timeline-region"
                  data-kind={region.kind}
                  data-region-id={region.id}
                  data-looped={
                    loop !== null &&
                    region.startSample >= loop.startSample &&
                    region.endSample <= loop.endSample
                      ? "true"
                      : undefined
                  }
                  key={region.id}
                  onClick={(event) => {
                    setSelectedRegionId(region.id);
                    if (event.detail === 0) {
                      practiceAudio.cancel();
                      clock?.seek(region.startSample);
                    }
                  }}
                  onKeyDown={(event) => handleRegionKey(event, selectAdjacent)}
                  ref={(element) => {
                    if (element === null) regionElements.current.delete(region.id);
                    else regionElements.current.set(region.id, element);
                  }}
                  style={{
                    left: `${String((region.startSample / timeline.durationSamples) * 100)}%`,
                    width: `${String(((region.endSample - region.startSample) / timeline.durationSamples) * 100)}%`,
                  }}
                  tabIndex={regionState.selectedRegionId === region.id ? 0 : -1}
                  type="button"
                >
                  <span className="region-name">{region.label}</span>
                  <span className="region-chords">
                    {region.chordLabels.length === 0
                      ? "No analysis"
                      : region.chordLabels.join(" · ")}
                  </span>
                </button>
              ))}
            </TimelineSurface>

            <fieldset
              hidden={
                !!songTitle && !practice.loop && !timeline.regions.some((r) => r.kind === "bar")
              }
              disabled={settingsDisabled}
              className="selection-actions"
              aria-label="Timeline selection actions"
            >
              <span>
                Selection: <strong>{selectedRegion?.label ?? "None"}</strong>
              </span>
              <label>
                Through{" "}
                <select
                  aria-label="Loop end Bar"
                  disabled={selectedRegion?.kind !== "bar" || practicePending}
                  value={loopEnd?.first === selectedRegion?.id ? loopEnd?.last : selectedRegion?.id}
                  onChange={(event) => {
                    if (selectedRegion !== undefined)
                      setLoopEnd({ first: selectedRegion.id, last: event.target.value });
                  }}
                >
                  {timeline.regions
                    .slice(timeline.regions.findIndex(({ id }) => id === selectedRegion?.id))
                    .filter(
                      (region, index, remaining) =>
                        region.kind === "bar" &&
                        remaining
                          .slice(0, index)
                          .every(
                            (prior, priorIndex) =>
                              prior.endSample === remaining[priorIndex + 1]!.startSample &&
                              prior.kind === "bar",
                          ),
                    )
                    .map((region) => (
                      <option value={region.id} key={region.id}>
                        {region.label} ·{" "}
                        {Math.round(region.startSample / snapshot.project.sampleRate)}s
                      </option>
                    ))}
                </select>
              </label>
              <Button
                className="secondary-button"
                disabled={practicePending || selectedRegion?.kind !== "bar"}
                onClick={() => {
                  if (selectedRegion?.kind === "bar")
                    void changePractice({
                      type: "set_loop",
                      firstBarId: selectedRegion.id,
                      lastBarId:
                        loopEnd?.first === selectedRegion.id ? loopEnd.last : selectedRegion.id,
                    });
                }}
              >
                <Repeat2 aria-hidden="true" size={16} />
                Set loop from selection
              </Button>
              <Button
                className="quiet-button"
                disabled={practicePending || practice.loop === null}
                onClick={() => void changePractice({ type: "clear_loop" })}
              >
                <RotateCcw aria-hidden="true" size={15} />
                Clear loop
              </Button>
              <output className="loop-status">
                Loop:{" "}
                {practice.loop?.status === "needs_review"
                  ? "Needs review — set the loop again"
                  : (timeline.regions.find(({ id }) => id === loopRegionId)?.label ?? "Off") +
                    (practice.loop !== null && practice.loop.lastBarId !== practice.loop.firstBarId
                      ? ` through ${timeline.regions.find(({ id }) => id === practice.loop?.lastBarId)?.label ?? "missing Bar"}`
                      : "")}
              </output>
            </fieldset>
            <fieldset className="practice-controls" aria-label="Practice settings">
              <label>Playback speed {speed}</label>
              <output aria-label="Practice settings status">{practiceMessage}</output>
            </fieldset>
          </section>

          <footer className="transport" aria-label="Playback controls">
            {play}
            <div className="practice-navigation">
              {(["bar", "chord"] as const).map((kind) => (
                <fieldset
                  key={kind}
                  className="step-pair"
                  aria-label={kind === "bar" ? "Bar navigation" : "Chord navigation"}
                >
                  <Button
                    className="step-half"
                    disabled={clock === null || snapshot.project.activeView === null}
                    aria-label={"Previous " + kind}
                    onClick={() => navigate(kind, -1)}
                  >
                    {songTitle ? <ChevronLeft size={16} aria-hidden="true" /> : "Previous "}
                    {kind}
                  </Button>
                  <Button
                    className="step-half"
                    disabled={clock === null || snapshot.project.activeView === null}
                    aria-label={"Next " + kind}
                    onClick={() => navigate(kind, 1)}
                  >
                    {songTitle ? "" : "Next "}
                    {kind}
                    {songTitle ? <ChevronRight size={16} aria-hidden="true" /> : null}
                  </Button>
                </fieldset>
              ))}
            </div>
            <PositionReadout clock={clock} sampleRate={snapshot.project.sampleRate} />
            <span
              className="source-status"
              role={
                playbackError !== null || (practiceAudio.status !== "" && !practiceAudio.counting)
                  ? "alert"
                  : "status"
              }
            >
              {practiceAudio.status ||
                (playbackError ??
                  (readyPlayback === null
                    ? "Preparing verified Source…"
                    : archiveNotice || "Verified local playback"))}
            </span>
          </footer>

          {songTitle && (
            <nav aria-label="Editing tools" className="studio-tabs">
              {(
                [
                  ["Practice", Guitar],
                  ["Chords", AudioLines],
                  ["Lyrics", Captions],
                  ["Timing", Timer],
                ] as const
              ).map(([name, Icon]) => (
                <button key={name} aria-pressed={panel === name} onClick={() => setPanel(name)}>
                  <Icon size={17} />
                  {name}
                </button>
              ))}
            </nav>
          )}
          <div className="studio-body" data-panel={songTitle ? panel : "All"}>
            <ChordEditor
              onDraftChange={setDraftOpen}
              clock={songTitle || timeline.chords.length >= 32 ? clock : undefined}
              api={api}
              snapshot={snapshot}
            />
            <PracticeControls
              project={snapshot.project}
              pending={settingsDisabled}
              change={(action) => void changePractice(action)}
              clock={clock}
            />
            <div className="lyrics-controls">
              <LyricsSelection
                onDirty={setLyricsDirty}
                timingDirty={timingDirty}
                onSaving={setSavingLyrics}
                studio={!!songTitle}
                key={snapshot.project.id}
                api={api}
                snapshot={snapshot}
              />
              <LyricsTiming
                onDirty={setTimingDirty}
                savingLyrics={savingLyrics}
                visible={!songTitle || panel === "Timing"}
                studio={!!songTitle}
                cue={
                  lineCue?.documentId === snapshot.project.activeView?.lyricsDocumentId
                    ? lineCue
                    : undefined
                }
                key={`timing:${snapshot.project.id}`}
                api={api}
                snapshot={snapshot}
              />
            </div>
            <section className="content-section" aria-labelledby="content-heading">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Reference content</p>
                  <h2 id="content-heading">Lyrics and instrumental sections</h2>
                </div>
              </div>
              <LyricsViewport
                compact={!!songTitle}
                rate={snapshot.project.sampleRate}
                onLine={
                  panel === "Timing"
                    ? (id) =>
                        setLineCue({
                          id,
                          documentId: snapshot.project.activeView?.lyricsDocumentId,
                        })
                    : undefined
                }
                clock={clock}
                content={content}
              />
            </section>
          </div>
        </>
      )}
    </main>
  );
}

function PlaybackButton({
  counting = false,
  clock,
  disabled,
  onToggle,
}: {
  clock: PlaybackClock | null;
  disabled: boolean;
  onToggle: () => void;
  counting?: boolean;
}) {
  const playing = useClockPlaying(clock);
  return (
    <Tooltip.Provider>
      <Tooltip.Root>
        <Tooltip.Trigger
          aria-label={counting ? "Cancel count-in" : playing ? "Pause" : "Play"}
          className="play-button"
          onClick={onToggle}
          render={<Button disabled={disabled} />}
        >
          {playing ? <Pause aria-hidden="true" size={19} /> : <Play aria-hidden="true" size={19} />}
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Positioner sideOffset={8}>
            <Tooltip.Popup className="control-tooltip" role="tooltip">
              {counting ? "Cancel count-in" : playing ? "Pause" : "Play"}
            </Tooltip.Popup>
          </Tooltip.Positioner>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function PositionReadout({
  clock,
  sampleRate,
}: {
  clock: PlaybackClock | null;
  sampleRate: number;
}) {
  const elapsedSeconds = useClockElapsedSeconds(clock, sampleRate);
  return (
    <output aria-label="Current Project Time" aria-live="off" className="position-readout">
      {formatElapsedSeconds(elapsedSeconds)}
    </output>
  );
}

function useClockPlaying(clock: PlaybackClock | null) {
  const subscribe = useCallback(
    (listener: () => void) =>
      clock?.subscribeSelection(({ playing }) => playing, listener) ?? emptySubscribe(),
    [clock],
  );
  const getSnapshot = useCallback(() => clock?.getSnapshot().playing ?? false, [clock]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

function useClockElapsedSeconds(clock: PlaybackClock | null, sampleRate: number) {
  const subscribe = useCallback(
    (listener: () => void) =>
      clock?.subscribeSelection(
        ({ positionSamples }) => Math.floor(positionSamples / sampleRate),
        listener,
      ) ?? emptySubscribe(),
    [clock, sampleRate],
  );
  const getSnapshot = useCallback(
    () => Math.floor((clock?.getSnapshot().positionSamples ?? 0) / sampleRate),
    [clock, sampleRate],
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

function handleRegionKey(
  event: KeyboardEvent<HTMLButtonElement>,
  selectAdjacent: (direction: -1 | 1) => void,
) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  selectAdjacent(event.key === "ArrowLeft" ? -1 : 1);
}

function formatDuration(samples: number, sampleRate: number): string {
  return formatElapsedSeconds(samples / sampleRate);
}

function formatElapsedSeconds(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)}:${Math.floor(seconds % 60)
    .toString()
    .padStart(2, "0")}`;
}

const emptySubscribe = () => () => undefined;

export function EmptyWorkspace({
  busy,
  error,
  onChoose,
  youtube,
  children,
}: {
  busy: boolean;
  error: string | null;
  onChoose: () => void;
  youtube?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <main className="empty-workspace" aria-labelledby="empty-heading">
      <Brand />
      <section className="import-panel">
        <div className="record-art" aria-hidden="true">
          <div className="disc" />
          <div className="sleeve">
            <span>OC</span>
          </div>
        </div>
        <div className="import-copy">
          <h1 id="empty-heading">Open a recording</h1>
          <p>Paste a YouTube link to play along with chords and lyrics.</p>
          {youtube}
          <small>
            Use recordings you have permission to save. Audio stays on this device. Lyrics search
            uses YouTube and LRCLIB.
          </small>
        </div>
      </section>
      <div className="start-actions">
        <Button className="secondary-button" disabled={busy} onClick={onChoose}>
          <FolderOpen aria-hidden="true" size={18} />
          {busy ? "Creating Project…" : "Choose local recording"}
        </Button>
        {children}
      </div>
      {error === null ? null : <p role="alert">{error}</p>}
    </main>
  );
}
