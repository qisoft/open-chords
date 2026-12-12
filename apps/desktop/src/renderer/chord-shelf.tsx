/* oxlint-disable jsx-a11y/prefer-tag-over-role -- The SVG is an accessible diagram. */
import { chordDiagram, type ChordDiagram } from "@open-chords/domain";
import { ChevronRight, Guitar, Piano, X } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { PlaybackClock } from "./playback-clock.ts";
import type { WorkspaceTimeline } from "./workspace-timeline.ts";

type Chords = WorkspaceTimeline["chords"];
export type Instrument = Parameters<typeof chordDiagram>[1];
// Prefer familiar open positions to a movable barre high up the neck.
const openShapes = new Map<string, number[]>([
  ["C", [-1, 3, 2, 0, 1, 0]],
  ["D", [-1, -1, 0, 2, 3, 2]],
  ["G", [3, 2, 0, 0, 0, 3]],
  ["A", [-1, 0, 2, 2, 2, 0]],
  ["Am", [-1, 0, 2, 2, 1, 0]],
  ["Dm", [-1, -1, 0, 2, 3, 1]],
  ["Cmaj7", [-1, 3, 2, 0, 0, 0]],
  ["Dmaj7", [-1, -1, 0, 2, 2, 2]],
  ["Amaj7", [-1, 0, 2, 1, 2, 0]],
  ["Am7", [-1, 0, 2, 0, 1, 0]],
  ["Dm7", [-1, -1, 0, 2, 1, 1]],
  ["Cadd9", [-1, 3, 2, 0, 3, 0]],
  ["Dadd9", [-1, 5, 4, 2, 3, 0]],
  ["Gadd9", [3, 0, 0, 0, 0, 3]],
  ["Dsus2", [-1, -1, 0, 2, 3, 0]],
  ["Dsus4", [-1, -1, 0, 2, 3, 3]],
  ["Asus2", [-1, 0, 2, 2, 0, 0]],
  ["Asus4", [-1, 0, 2, 2, 3, 0]],
]);
function ChordName({ name }: { name: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    let width = 0;
    const fit = () => {
      if (!node.clientWidth || node.clientWidth === width) return;
      width = node.clientWidth;
      node.style.fontSize = "";
      if (node.scrollWidth > width) {
        const size = parseFloat(getComputedStyle(node).fontSize);
        node.style.fontSize = (size * (width - 1)) / node.scrollWidth + "px";
      }
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [name]);
  return (
    <span className="shape-name" ref={ref} title={name}>
      {name}
    </span>
  );
}

function Diagram({
  label,
  shape,
  instrument,
}: {
  label: string;
  shape: ChordDiagram;
  instrument: Instrument;
}) {
  if (shape.kind === "piano") {
    const notes = shape.bass === null ? shape.notes : [shape.bass, ...shape.notes];
    const low = Math.floor(Math.min(...notes) / 12) * 12;
    const high = Math.ceil((Math.max(...notes) + 1) / 12) * 12;
    const keys = Array.from({ length: high - low }, (_, i) => low + i);
    const white = keys.filter((n) => [0, 2, 4, 5, 7, 9, 11].includes(n % 12));
    const black = keys.filter((n) => !white.includes(n));
    return (
      <svg
        viewBox={"0 0 " + white.length * 14 + " 68"}
        role="img"
        aria-label={
          label +
          " piano keys " +
          shape.notes.join(", ") +
          (shape.bass === null ? "" : ", bass " + shape.bass)
        }
      >
        {white.map((n, i) => (
          <rect
            key={n}
            x={14 * i}
            width="13"
            height="66"
            rx="2"
            fill={notes.includes(n) ? "var(--accent)" : "#efebe4"}
          />
        ))}
        {black.map((n) => (
          <rect
            key={n}
            x={14 * white.filter((v) => v < n).length - 5}
            width="9"
            height="40"
            rx="1"
            stroke="#181414"
            fill={notes.includes(n) ? "var(--accent)" : "#211d1c"}
          />
        ))}
      </svg>
    );
  }
  const open = instrument === "guitar" ? openShapes.get(label) : undefined;
  const frets = open ?? (shape.kind === "strings" ? shape.frets : null);
  if (!frets) return <small>Shape unavailable</small>;
  const barre = !open && shape.kind === "strings" ? shape.barre : null;
  const first =
    Math.max(...frets) <= 4 || frets.includes(0) ? 1 : Math.min(...frets.filter((f) => f > 0));
  const rows = Math.max(4, Math.max(...frets) - first + 1);
  const height = rows * 15;
  const x = (i: number) => 20 + (i * 65) / (frets.length - 1);
  const y = (f: number) => 20 + (f - first + 0.5) * 15;
  const stops = frets.map((f) => (f < 0 ? "×" : f)).join(" ");
  return (
    <svg
      viewBox={"0 0 102 " + (height + 40)}
      role="img"
      aria-label={
        label +
        " frets " +
        stops +
        (barre ? " barre " + barre : "") +
        ", strings " +
        frets.length +
        " to 1 from left to right"
      }
    >
      {first > 1 && (
        <text x="12" y="31" fontSize="11" fill="currentColor" textAnchor="end">
          {first}
        </text>
      )}
      {Array.from({ length: rows + 1 }, (_, n) => (
        <path
          key={n}
          d={"M20 " + (20 + n * 15) + "h65"}
          stroke={n === 0 && first === 1 ? "#ded2c9" : "#776b65"}
          strokeWidth={n === 0 && first === 1 ? 3 : 1}
        />
      ))}
      {frets.map((f, i) => (
        <g key={i}>
          <path d={"M" + x(i) + " 20v" + height} stroke="#ad9d93" strokeWidth={0.85} />
          <text
            x={x(i)}
            y={height + 35}
            textAnchor="middle"
            fill="currentColor"
            fontSize={11}
            fontWeight={650}
            opacity={i === 0 || i === frets.length - 1 ? 1 : 0.62}
          >
            {frets.length - i}
          </text>
          {f === 0 ? (
            <circle cx={x(i)} cy={9} r={3.5} fill="none" stroke="currentColor" strokeWidth={1.5} />
          ) : f < 0 ? (
            <path
              d={"M" + (x(i) - 3.5) + " 5l7 7m0 -7l-7 7"}
              stroke="currentColor"
              strokeWidth={1.6}
            />
          ) : (
            <circle cx={x(i)} cy={y(f)} r={5} fill="var(--accent)" />
          )}
        </g>
      ))}
      {barre !== null && frets.includes(barre) && (
        <line
          x1={x(frets.indexOf(barre))}
          x2={x(frets.lastIndexOf(barre))}
          y1={y(barre)}
          y2={y(barre)}
          stroke="var(--accent)"
          strokeWidth="9"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}
export function ChordShelf({
  chords,
  clock,
  instrument,
  expanded,
  toggle,
}: {
  chords: Chords;
  clock: PlaybackClock | null;
  instrument: Instrument;
  expanded: boolean;
  toggle: () => void;
}) {
  const shapes = useMemo(() => {
    const all = new Map<string, ChordDiagram>();
    for (const { value, label } of chords)
      if (value?.kind === "chord" && !all.has(label))
        all.set(label, chordDiagram(value, instrument));
    return all;
  }, [chords, instrument]);
  const cursor = useSyncExternalStore(
    (listener) => clock?.subscribe(listener) ?? (() => undefined),
    () => {
      const pos = clock?.getSnapshot().positionSamples ?? 0;
      let low = 0,
        high = chords.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (chords[mid]!.endSample <= pos) low = mid + 1;
        else high = mid;
      }
      return low < chords.length && chords[low]!.startSample <= pos ? low : ~low;
    },
  );
  const index = cursor < 0 ? ~cursor : cursor;
  const active = chords[cursor];
  const playing = active && shapes.has(active.label) ? active.label : null;
  const next =
    index >= chords.length
      ? undefined
      : chords.slice(index).find((c) => shapes.has(c.label) && c.label !== playing)?.label;
  const label = playing ?? next;
  const Icon = instrument === "piano" ? Piano : Guitar;
  const live = label && (
    <>
      <span className="shape-info" data-playing={playing ? "true" : undefined}>
        <small>{playing ? "Playing" : "Up next"}</small>
        <strong>
          <ChordName name={label} />
        </strong>
        {playing && next && (
          <span className="shape-next">
            <ChevronRight aria-hidden size={13} />
            <ChordName name={next} />
          </span>
        )}
      </span>
      <Diagram instrument={instrument} label={label} shape={shapes.get(label)!} />
    </>
  );
  if (!expanded)
    return live ? (
      <button
        className="shape-mini"
        onClick={toggle}
        title="Show chord shapes (G)"
        aria-label={"Show chord shapes · " + label}
      >
        {live}
      </button>
    ) : null;
  return (
    <aside className="shape-panel" aria-label="Chord shapes">
      <header>
        <Icon size={17} aria-hidden />
        <strong>Chord shapes</strong>
        <button onClick={toggle} aria-label="Hide chord shapes">
          <X size={17} />
        </button>
      </header>
      {live && <div className="shape-live">{live}</div>}
      <div className="shape-caption">
        {instrument} · {shapes.size} {shapes.size === 1 ? "chord" : "chords"}
      </div>
      <div className="shape-grid">
        {[...shapes].map(([name, shape]) => (
          <div key={name} aria-current={playing === name ? "true" : undefined}>
            <strong>
              <ChordName name={name} />
            </strong>
            <Diagram instrument={instrument} label={name} shape={shape} />
          </div>
        ))}
        {!shapes.size && <p>No chords detected.</p>}
      </div>
    </aside>
  );
}
