import { Dialog } from "@base-ui/react/dialog";
import type {
  DesktopResponse,
  KaraokeTiming,
  OpenChordsDesktopApi,
  ProjectSnapshotResponse,
} from "@open-chords/contracts";
import { alignmentLanguage } from "@open-chords/domain";
import { Check, Play, Square, AudioLines, X } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import { LyricsTiming } from "./lyrics-timing.tsx";
import type { PlaybackClock } from "./playback-clock.ts";
import { timingProgress } from "./use-karaoke-timing.ts";
import type { WorkspaceLyricLine } from "./workspace-content.ts";

type Props = {
  onOpenChange: (open: boolean) => void;
  timingState: KaraokeTiming["state"] | undefined;
  retryTiming: () => void;
  api: OpenChordsDesktopApi;
  snapshot: ProjectSnapshotResponse;
  audio: RefObject<HTMLAudioElement | null>;
  clock: PlaybackClock | null;
  lines: WorkspaceLyricLine[];
};

export function WordSync(props: Props) {
  const [open, setOpen] = useState(false);
  const changeOpen = (value: boolean) => {
    setOpen(value);
    props.onOpenChange(value);
  };
  const timed = props.lines.some((line) => line.tokens.some((token) => token.startSample !== null));
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger className="sync-words">
        <AudioLines size={16} aria-hidden="true" />
        {timed ? "Word timing" : "Sync words"}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="model-packs-backdrop" />
        <Dialog.Popup className="model-packs word-dialog">
          <header>
            <Dialog.Title>
              <AudioLines size={22} />
              Word timing
            </Dialog.Title>
            <Dialog.Close aria-label="Close">
              <X size={18} />
            </Dialog.Close>
          </header>
          {open && (
            <TimingPanel
              key={JSON.stringify([
                props.snapshot.project.id,
                props.snapshot.project.activeView?.lyricsAlignmentId,
              ])}
              {...props}
              close={() => changeOpen(false)}
            />
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function TimingPanel({
  api,
  snapshot,
  audio,
  clock,
  lines,
  close,
  timingState,
  retryTiming,
}: Props & { close: () => void }) {
  const progress = timingProgress(timingState);
  const project = snapshot.project;
  const active = project.activeView;
  const rate = project.sampleRate;
  const choices = lines.filter(
    (line) => line.tokens.length && line.startSample !== null && line.endSample !== null,
  );
  const [index, setIndex] = useState(() => {
    const pos = clock?.getSnapshot().positionSamples ?? 0;
    const next = choices.findIndex((line) => line.endSample! > pos);
    return next < 0 ? Math.max(0, choices.length - 1) : next;
  });
  const [capture, setCapture] = useState<WorkspaceLyricLine>();
  const line = capture ?? choices[index];
  const [models, setModels] = useState<Extract<
    DesktopResponse,
    { type: "models.result" }
  > | null>();
  const available = models === undefined ? null : !!models?.runtime?.available;
  const document = project.lyricsDocuments.find((doc) => doc.id === active?.lyricsDocumentId);
  const language = document && alignmentLanguage(document);
  const pack = models?.packs.find((item) => item.language === language);
  const [downloading, setDownloading] = useState(false);
  const [problem, setProblem] = useState("");
  async function installAndAlign() {
    if (!pack) return;
    setDownloading(true);
    setProblem("");
    try {
      const result = await api.models.perform({ type: "install", packId: pack.id });
      if (result.type === "desktop.error") {
        setProblem(result.message);
        return;
      }
      setModels(result);
      if (!result.packs.some((item) => item.id === pack.id && item.installed)) {
        setProblem("Pack installation did not finish.");
        return;
      }
      const job = await api.alignment.perform({
        type: "start",
        projectId: project.id,
        expectedProjectRevisionId: snapshot.projectRevisionId,
      });
      if (job.type === "desktop.error") setProblem(job.message);
    } catch {
      setProblem("Could not start word alignment. Check the language pack and retry.");
    } finally {
      setDownloading(false);
    }
  }
  const [marks, setMarks] = useState<number[]>([]);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const tap = useRef<HTMLButtonElement>(null);
  const complete = line && marks.length === line.tokens.length + 1;
  useEffect(() => {
    let live = true;
    const player = audio.current;
    player?.pause();
    void api.models
      .perform({ type: "status" })
      .then((response) => {
        if (live) setModels(response.type === "models.result" ? response : null);
        return response;
      })
      .catch(() => {
        if (live) setModels(null);
      });
    return () => {
      live = false;
      player?.pause();
    };
  }, [api, audio]);
  useEffect(() => {
    if (!recording || !line || !clock) return undefined;
    tap.current?.focus();
    return clock.subscribe(() => {
      const pos = clock.getSnapshot().positionSamples;
      if (pos >= line.endSample!) {
        setRecording(false);
        audio.current?.pause();
        setMarks((prior) =>
          prior.length === line.tokens.length ? [...prior, line.endSample!] : prior,
        );
      }
    });
  }, [recording, line, clock, audio]);
  async function start() {
    if (!line || !audio.current || !clock) return;
    setMessage("");
    setCapture(line);
    setMarks([]);
    setRecording(true);
    clock.seek(Math.max(0, line.startSample! - rate * 1.5));
    try {
      await audio.current.play();
    } catch {
      setRecording(false);
      setCapture(undefined);
      setMessage("Playback could not start. Check the recording.");
    }
  }
  function mark() {
    if (!line || !clock || !clock.getSnapshot().playing || complete) return;
    const pos = clock.getSnapshot().positionSamples;
    if (pos < line.startSample! || pos > line.endSample! || pos <= (marks.at(-1) ?? -1)) return;
    setMarks([...marks, pos]);
    if (marks.length === line.tokens.length) {
      setRecording(false);
      audio.current?.pause();
    }
  }
  async function save() {
    const alignmentId = active?.lyricsAlignmentId;
    if (!active || !alignmentId || !line || !complete) return;
    setBusy(true);
    try {
      const layer = project.editLayers.find((item) => item.id === active.editLayerId);
      const response = await api.project.commitEditTransaction({
        projectId: project.id,
        expectedProjectRevisionId: snapshot.projectRevisionId,
        transaction: {
          id: "transaction_" + crypto.randomUUID().replaceAll("-", ""),
          parentTransactionId: layer?.transactions[active.editHistoryPosition - 1]?.id ?? null,
          operations: [
            {
              type: "set_lyrics_line_timing",
              alignmentId,
              lineId: line.id,
              timing: {
                state: "matched",
                startSample: line.startSample!,
                endSample: line.endSample!,
                assertion: { state: "asserted", reasonCodes: ["user_authored"], evidence: [] },
              },
            },
            ...line.tokens.map((token, i) => ({
              type: "set_lyrics_timing" as const,
              alignmentId,
              tokenId: token.id,
              timing: {
                state: "matched" as const,
                startSample: marks[i]!,
                endSample: marks[i + 1]!,
                assertion: {
                  state: "asserted" as const,
                  reasonCodes: ["user_authored" as const],
                  evidence: [],
                },
              },
            })),
          ],
        },
      });
      if (response.type === "desktop.error") setMessage(response.message);
      else {
        clock?.seek(line.startSample!);
        close();
      }
    } catch {
      setMessage("Unable to save these timings. Check the line and try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {line?.corrected && (
        <p>
          Corrected timing uses the full recording and isolated vocals. Manual marks override this
          line.
        </p>
      )}
      <div className="auto-sync">
        <h3>Automatic word timing</h3>
        {progress ? (
          <>
            <output>{progress}</output>
            <p>
              Long recordings can take several minutes. You can play other songs while this runs.
              Keep Open Chords open until sync finishes.
            </p>
          </>
        ) : timingState === "failed" ? (
          <>
            <p>Word sync stopped before it could save the timings.</p>
            <button disabled={recording || busy || marks.length > 0} onClick={retryTiming}>
              Retry sync
            </button>
          </>
        ) : timingState === "ready" ? (
          <p>Word timings saved on this device.</p>
        ) : available === null ? (
          <p>Checking local audio tools…</p>
        ) : available ? (
          <>
            {!pack ? (
              <p>Word alignment supports English and Russian lyrics.</p>
            ) : pack.installed ? (
              <p>Align the lyrics with the recording, then choose the result below.</p>
            ) : (
              <>
                <p>
                  {models?.offline
                    ? "Turn off Offline Mode to download a language pack."
                    : "Download once. The recording stays on this device."}
                </p>
                <button
                  className="tap-action"
                  disabled={recording || busy || downloading || models?.offline}
                  onClick={() => void installAndAlign()}
                >
                  {downloading
                    ? "Installing…"
                    : "Install " +
                      (language === "en" ? "English" : "Russian") +
                      " & align · " +
                      Math.ceil(pack.transferBytes / 1048576) +
                      " MiB"}
                </button>
              </>
            )}

            {problem && <p role="alert">{problem}</p>}
          </>
        ) : (
          <p>
            Automatic alignment is unavailable in this build. You can still mark words by ear on
            timed lines.
          </p>
        )}
        {!progress && available !== null && !recording && !busy && !marks.length && (
          <LyricsTiming
            quick
            available={available && !!pack?.installed && !recording && !busy && !downloading}
            api={api}
            snapshot={snapshot}
          />
        )}
      </div>
      {line && <h3>Manual timing</h3>}
      {line?.previewEligible && (
        <p>
          These lyrics have line timestamps only. Sound changes can suggest word starts, but
          instruments can trigger them too. Mark this line by ear for exact timing.
        </p>
      )}
      {line && (
        <div className="tap-panel">
          <label>
            Line
            <select
              disabled={busy || recording}
              value={index}
              onChange={(event) => {
                setCapture(undefined);
                setIndex(Number(event.target.value));
                setMarks([]);
                setMessage("");
              }}
            >
              {choices.map((item, i) => (
                <option key={item.id} value={i}>
                  {i + 1} · {item.text}
                </option>
              ))}
            </select>
          </label>
          <p>Press Space as each word starts. Press once more when the last word ends.</p>
          <div className="tap-words">
            {line.tokens.map((token, i) => (
              <span
                key={token.id}
                data-marked={i < marks.length}
                aria-current={recording && i === marks.length}
              >
                {token.text}
              </span>
            ))}
          </div>
          {recording ? (
            <>
              <button
                ref={tap}
                type="button"
                className="tap-action"
                onKeyDown={(event) => {
                  if (event.code === "Space") {
                    event.preventDefault();
                    if (!event.repeat) mark();
                  }
                }}
                onClick={mark}
              >
                {marks.length === line.tokens.length
                  ? "End line"
                  : "Tap “" + line.tokens[marks.length]!.text + "”"}
              </button>
              <button
                onClick={() => {
                  audio.current?.pause();
                  setRecording(false);
                }}
              >
                <Square size={16} aria-hidden="true" />
                Stop
              </button>{" "}
              <span className="tap-count">
                Marked {marks.length} of {line.tokens.length}
              </span>
            </>
          ) : (
            <>
              <button
                disabled={busy || !clock}
                className={complete ? "" : "tap-action"}
                onClick={() => void start()}
              >
                <Play size={16} aria-hidden="true" />
                {marks.length ? "Try again" : "Play line"}
              </button>
              {complete && (
                <button disabled={busy} className="tap-action" onClick={() => void save()}>
                  <Check size={16} aria-hidden="true" />
                  Save timing
                </button>
              )}
            </>
          )}
          {message && <p role="alert">{message}</p>}
        </div>
      )}
    </>
  );
}
