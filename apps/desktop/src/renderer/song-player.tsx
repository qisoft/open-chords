import type { KaraokeTiming, MediaPlaybackResponse } from "@open-chords/contracts";
import {
  ArrowLeft,
  PanelRight,
  LoaderCircle,
  RefreshCw,
  MicVocal,
  Volume2,
  VolumeX,
  Minus,
  Gauge,
  AudioLines,
  ChevronLeft,
  ChevronRight,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { previewLine, readAttacks, type Attack } from "./acoustic-cues.ts";
import { ChordShelf, type Instrument } from "./chord-shelf.tsx";
import { Karaoke } from "./karaoke.tsx";
import { LyricsViewport } from "./lyrics-viewport.tsx";
import type { PlaybackClock } from "./playback-clock.ts";
import { PlayerShortcuts } from "./player-shortcuts.tsx";
import { timingProgress } from "./use-karaoke-timing.ts";
import type { WorkspaceContent } from "./workspace-content.ts";
import type { WorkspaceTimeline } from "./workspace-timeline.ts";

export function Brand() {
  return (
    <div className="brand">
      <AudioLines aria-hidden="true" size={27} />
      Open Chords
    </div>
  );
}

export function timeLabel(samples: number, rate: number) {
  const seconds = Math.floor(samples / rate);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function useClockSubscription(clock: PlaybackClock | null) {
  return useCallback(
    (listener: () => void) => clock?.subscribe(listener) ?? (() => undefined),
    [clock],
  );
}

function Scrubber({
  clock,
  rate,
  duration,
}: {
  clock: PlaybackClock | null;
  rate: number;
  duration: number;
}) {
  const position = useSyncExternalStore(
    useClockSubscription(clock),
    () => Math.floor(((clock?.getSnapshot().positionSamples ?? 0) / rate) * 10) / 10,
  );
  const elapsed = timeLabel(position * rate, rate);
  return (
    <div className="scrubber">
      <span>{elapsed}</span>
      <input
        aria-label="Song position"
        type="range"
        min={0}
        step={0.1}
        max={duration / rate}
        value={position}
        aria-valuetext={elapsed}
        disabled={!clock}
        onChange={(event) => clock?.seek(event.target.valueAsNumber * rate)}
      />
      <span>{timeLabel(duration, rate)}</span>
    </div>
  );
}

function ChordGrid({
  clock,
  rate,
  chords,
}: {
  clock: PlaybackClock | null;
  rate: number;
  chords: WorkspaceTimeline["chords"];
}) {
  const current = useSyncExternalStore(useClockSubscription(clock), () => {
    const position = clock?.getSnapshot().positionSamples ?? 0;
    let low = 0,
      high = chords.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (chords[middle]!.endSample <= position) low = middle + 1;
      else high = middle;
    }
    return low < chords.length && chords[low]!.startSample <= position ? low : -1;
  });
  const grid = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    if (!follow) return;
    const pane = grid.current;
    const cell = pane?.children[current];
    if (!pane || !(cell instanceof HTMLElement)) return;
    const rowHeight = cell.offsetHeight + parseFloat(getComputedStyle(pane).rowGap);
    const top =
      cell.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 3;
    const rows = Math.floor(pane.clientHeight / rowHeight);
    pane.scrollTop = Math.max(0, top - Math.floor(Math.max(0, rows - 1) / 2) * rowHeight);
  }, [current, follow]);
  return (
    <section className="chord-pane">
      <header>
        <h2>Chords</h2>
        <button aria-pressed={follow} onClick={() => setFollow(!follow)}>
          Follow chords
        </button>
      </header>
      <div className="chord-grid" ref={grid} onWheel={() => setFollow(false)}>
        {chords.map((chord, index) => {
          const label =
            chord.label === "Unknown chord" ? "?" : chord.label === "N" ? "–" : chord.label;
          return (
            <button
              key={chord.id}
              className="timeline-chord"
              data-chord={chord.label}
              aria-current={index === current ? true : undefined}
              aria-label={chord.label + " at " + timeLabel(chord.startSample, rate)}
              onClick={() => {
                setFollow(true);
                clock?.seek(chord.startSample);
              }}
            >
              <strong>{label}</strong>
              <small>{timeLabel(chord.startSample, rate)}</small>
            </button>
          );
        })}
      </div>
      <p>
        {chords.length
          ? "Estimated from audio. Select a chord to jump to it."
          : "No chords detected. Reopen the link to retry analysis."}
      </p>
    </section>
  );
}

export function SongPlayer({
  instrument,
  togglePlayback,
  seekBy,
  stepSpeed,
  timingState,
  retryTiming,
  playback,
  title,
  timeline,
  content,
  clock,
  rate,
  play,
  speed,
  pending,
  simple,
  simplify,
  transpose,
  shift,
  volume,
  setVolume,
  wordTools,
  navigate,
  edit,
  source,
  message,
  onLibrary,
}: {
  instrument: Instrument;
  togglePlayback: () => void;
  seekBy: (delta: number) => void;
  stepSpeed: (direction: number) => void;
  timingState: KaraokeTiming["state"] | undefined;
  retryTiming: () => void;
  playback: Extract<MediaPlaybackResponse, { type: "media.playback_ready" }> | null;
  title: string;
  timeline: WorkspaceTimeline;
  content: WorkspaceContent;
  clock: PlaybackClock | null;
  rate: number;
  play: ReactNode;
  speed: ReactNode;
  pending: boolean;
  simple: boolean;
  simplify: (value: boolean) => void;
  transpose: number | null;
  shift: (value: number) => void;
  volume: number;
  setVolume: (value: number) => void;
  wordTools: ReactNode;
  navigate: (direction: -1 | 1) => void;
  edit: () => void;
  source: ReactNode;
  message: string;
  onLibrary: () => void;
}) {
  const lastVolume = useRef(1);
  const [karaoke, setKaraoke] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const toggleShapes = () => setExpanded((x) => !x);
  const toggleKaraoke = () => setKaraoke((x) => !x);
  const mute = () => {
    if (volume) lastVolume.current = volume;
    setVolume(volume ? 0 : lastVolume.current);
  };
  const [adding, setAdding] = useState(false);
  const [preview, setPreview] = useState<{ url: string; attacks: Attack[] }>();
  const [useEstimates, setUseEstimates] = useState(true);
  const progress = timingProgress(timingState);
  const corrected = content.lines.some((line) => line.corrected);
  const eligible =
    !corrected &&
    content.lines.some((line) => line.previewEligible) &&
    (timingState === "unavailable" || timingState === "failed");
  const url = playback?.playbackUrl;
  useEffect(() => {
    if (!karaoke || !eligible || !url || preview?.url === url) return undefined;
    const controller = new AbortController();
    void readAttacks(url, controller.signal)
      .then((attacks) => {
        if (!controller.signal.aborted) setPreview({ url, attacks });
        return attacks;
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview({ url, attacks: [] });
      });
    return () => controller.abort();
  }, [karaoke, eligible, url, preview]);
  const cues = useMemo(
    () =>
      !playback || preview?.url !== playback.playbackUrl
        ? content
        : {
            ...content,
            lines: content.lines.map((line) =>
              previewLine(line, preview.attacks, rate, playback.startSourceSample),
            ),
          },
    [content, preview, playback, rate],
  );
  const credits = title.match(/^(.+?)\s+[-–—]\s+(.+)$/u);
  return (
    <div className="song-player">
      <header className="song-bar">
        <button onClick={onLibrary} title="Library">
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Library</span>
        </button>
        <PlayerShortcuts
          pending={pending}
          toggle={togglePlayback}
          seek={seekBy}
          mute={mute}
          volume={(delta) =>
            setVolume(Math.min(100, Math.max(0, Math.round(volume * 100) + delta)) / 100)
          }
          speed={stepSpeed}
          transpose={(delta) => {
            if (transpose !== null && !pending && Math.abs(transpose + delta) <= 11)
              shift(transpose + delta);
          }}
          karaoke={toggleKaraoke}
          shapes={() => {
            if (karaoke) toggleShapes();
          }}
          escape={() => {
            if (adding) setAdding(false);
            else if (karaoke && expanded) setExpanded(false);
            else setKaraoke(false);
          }}
        />
        {karaoke && (
          <button
            aria-expanded={expanded}
            onClick={toggleShapes}
            title="Chord shapes (G)"
            aria-label="Chord shapes"
          >
            <PanelRight size={16} /> <span>Shapes</span>
          </button>
        )}
        <button aria-pressed={karaoke} onClick={toggleKaraoke} title="Karaoke (K)">
          <MicVocal size={16} aria-hidden="true" />
          Karaoke
        </button>
        <button onClick={edit} title="Edit & practice">
          <SlidersHorizontal size={16} />
          <span>Edit & practice</span>
        </button>
        <button
          title={adding ? "Close" : "Open song"}
          aria-expanded={adding}
          onClick={() => setAdding(!adding)}
        >
          {adding ? <X size={17} /> : <Plus size={17} />}
          <span>{adding ? "Close" : "Open song"}</span>
        </button>
      </header>
      {adding && <div className="song-import">{source}</div>}
      <div className="song-heading">
        <div className="disc" aria-hidden="true" />
        <div className="track-credits">
          <h1 id="workspace-heading">{(credits?.[2] ?? title).replace(/\.+$/u, "")}</h1>
          <p>{credits?.[1] ?? "Recording"}</p>
          {progress && (
            <output
              className="sync-status"
              title="Word timing runs in the background. Keep Open Chords open until it finishes."
            >
              <LoaderCircle aria-hidden size={14} />
              {progress}
            </output>
          )}
          {timingState === "failed" && (
            <button className="retry-sync" onClick={retryTiming}>
              <RefreshCw aria-hidden size={14} />
              Retry sync
            </button>
          )}
        </div>
        <fieldset className="mix-strip" aria-label="Song settings">
          <button
            className="simple-chords"
            aria-label="Simplify chords"
            aria-pressed={simple}
            disabled={pending || transpose === null}
            title={simple ? "Show full chords" : "Simplify chords for playing"}
            onClick={() => simplify(!simple)}
          >
            Simple
          </button>
          <div className="key-stepper" title="Transpose chord names in semitones">
            <button
              aria-label="Transpose down"
              title="Down one semitone"
              disabled={pending || transpose === null || transpose <= -11}
              onClick={() => shift((transpose ?? 0) - 1)}
            >
              <Minus size={16} />
            </button>
            <button
              className="pitch-readout"
              aria-label="Reset transposition"
              disabled={pending || !transpose}
              onClick={() => shift(0)}
            >
              {" "}
              <span>Transpose</span>
              <strong>
                {transpose && transpose > 0 ? "+" : ""}
                {transpose ?? 0} st
              </strong>
            </button>
            <button
              aria-label="Transpose up"
              title="Up one semitone"
              disabled={pending || transpose === null || transpose >= 11}
              onClick={() => shift((transpose ?? 0) + 1)}
            >
              <Plus size={16} />
            </button>
          </div>
          <label className="tempo">
            <Gauge aria-hidden="true" size={18} />
            {speed}
          </label>
          <div className="gain">
            <button aria-label={volume ? "Mute" : "Unmute"} onClick={mute}>
              {volume ? <Volume2 size={19} /> : <VolumeX size={19} />}
            </button>
            <input
              title={Math.round(volume * 100) + "%"}
              aria-valuetext={Math.round(volume * 100) + "%"}
              aria-label="Volume"
              type="range"
              min={0}
              max={100}
              value={Math.round(volume * 100)}
              onChange={(event) => setVolume(event.target.valueAsNumber / 100)}
            />
          </div>
        </fieldset>
      </div>
      {message && <output>{message}</output>}
      {karaoke ? (
        <div className="karaoke-stage" data-expanded={expanded}>
          <Karaoke
            content={useEstimates ? cues : content}
            chords={timeline.chords}
            clock={clock}
            rate={rate}
          />
          <ChordShelf
            instrument={instrument}
            chords={timeline.chords}
            clock={clock}
            expanded={expanded}
            toggle={toggleShapes}
          />
        </div>
      ) : (
        <div className="song-sheet">
          <ChordGrid clock={clock} rate={rate} chords={timeline.chords} />
          <section className="words-pane">
            <h2>Lyrics</h2>
            <LyricsViewport clock={clock} content={content} compact />
          </section>
        </div>
      )}
      <footer aria-label="Playback controls">
        <button
          className="step-chord"
          aria-label="Previous chord"
          disabled={!timeline.chords.length}
          onClick={() => navigate(-1)}
        >
          <ChevronLeft />
        </button>
        {play}
        <button
          className="step-chord"
          aria-label="Next chord"
          disabled={!timeline.chords.length}
          onClick={() => navigate(1)}
        >
          <ChevronRight />
        </button>
        <Scrubber clock={clock} rate={rate} duration={timeline.durationSamples} />
        {karaoke && corrected && (
          <span
            className="line-only"
            title="Combined word timing from W2V-BERT and Echora on the mix and isolated vocals"
          >
            Corrected timing
          </span>
        )}
        {karaoke &&
          eligible &&
          (cues.lines.some((line) => line.estimated) ? (
            <button
              type="button"
              className="line-only"
              aria-pressed={useEstimates}
              title="Toggle approximate word highlights based on sound changes. Sync words lets you set exact timestamps."
              onClick={() => setUseEstimates((value) => !value)}
            >
              {useEstimates ? "Estimated timing" : "Line timing"}
            </button>
          ) : (
            <span className="line-only">{preview?.url !== url ? "Listening…" : "Line timing"}</span>
          ))}
        {karaoke && wordTools}
      </footer>
    </div>
  );
}
