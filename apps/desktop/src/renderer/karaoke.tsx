import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { PlaybackClock } from "./playback-clock.ts";
import type { WorkspaceContent, WorkspaceLyricLine } from "./workspace-content.ts";
import type { WorkspaceTimeline } from "./workspace-timeline.ts";

type Chords = WorkspaceTimeline["chords"];
export function cueAt(lines: WorkspaceLyricLine[], position: number) {
  const next = lines.findIndex((line) => line.startSample !== null && line.startSample > position);
  const index = (next === -1 ? lines.length : next) - 1;
  const active = lines[index];
  return active && position < active.endSample! ? index : ~(index + 1);
}

export function Karaoke({
  content,
  chords,
  clock,
  rate,
}: {
  content: WorkspaceContent;
  chords: Chords;
  clock: PlaybackClock | null;
  rate: number;
}) {
  const lines = useMemo(
    () =>
      content.lines
        .map((line) => {
          if (line.startSample !== null && line.endSample !== null) return line;
          const timed = line.tokens.filter(
            (token) => token.startSample !== null && token.endSample !== null,
          );
          return timed.length
            ? { ...line, startSample: timed[0]!.startSample, endSample: timed.at(-1)!.endSample }
            : line;
        })
        .filter(
          (l) => l.startSample !== null && l.endSample !== null && l.endSample > l.startSample,
        )
        .toSorted((a, b) => a.startSample! - b.startSample!),
    [content],
  );
  const select = useCallback((pos: number) => cueAt(lines, pos), [lines]);
  const subscribe = useCallback(
    (listener: () => void) =>
      clock?.subscribeSelection((s) => select(s.positionSamples), listener) ?? (() => undefined),
    [clock, select],
  );
  const cue = useSyncExternalStore(subscribe, () =>
    select(clock?.getSnapshot().positionSamples ?? 0),
  );
  const current = lines[cue];
  const next = lines[cue < 0 ? ~cue : cue + 1];
  const previous = lines[cue < 0 ? ~cue - 1 : cue - 1];
  const gapStart = previous?.endSample ?? 0;
  // Page long instrumental breaks so the player can read the upcoming chords.
  const pageSize = rate * 6;
  const getPage = useCallback(
    (pos: number) => (current ? 0 : Math.max(0, Math.floor((pos - gapStart) / pageSize))),
    [current, gapStart, pageSize],
  );
  const page = useSyncExternalStore(
    useCallback(
      (listener) =>
        clock?.subscribeSelection((s) => getPage(s.positionSamples), listener) ?? (() => undefined),
      [clock, getPage],
    ),
    () => getPage(clock?.getSnapshot().positionSamples ?? 0),
  );
  const start = current?.startSample ?? gapStart + page * pageSize;
  const end =
    current?.endSample ??
    Math.min(start + pageSize, next?.startSample ?? chords.at(-1)?.endSample ?? start + pageSize);
  if (!lines.length)
    return (
      <section className="karaoke-empty">
        Add timed lyrics in Edit & practice to use karaoke.
      </section>
    );
  return (
    <section className="karaoke" aria-label="Karaoke" lang={content.lyricsLanguage}>
      <SongLine
        current={previous}
        neighbor="Previous"
        start={previous?.startSample ?? 0}
        end={previous?.endSample ?? 0}
        clock={clock}
        chords={chords}
      />
      <SongLine current={current} start={start} end={end} clock={clock} chords={chords} />
      <SongLine
        current={next}
        neighbor="Next"
        start={next?.startSample ?? 0}
        end={next?.endSample ?? 0}
        clock={clock}
        chords={chords}
      />
    </section>
  );
}

function SongLine({
  current,
  neighbor,
  start,
  end,
  chords,
  clock,
}: {
  current: WorkspaceLyricLine | undefined;
  neighbor?: "Previous" | "Next";
  start: number;
  end: number;
  chords: Chords;
  clock: PlaybackClock | null;
}) {
  const changes = useMemo(
    () =>
      chords.filter(
        (c) => c.startSample < end && c.endSample > start && (!neighbor || c.label !== "N"),
      ),
    [chords, start, end, neighbor],
  );
  const surface = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = surface.current;
    const words = text.current;
    if (!root || !words) return undefined;
    const timedWords = Array.from(words.querySelectorAll<HTMLElement>("[data-word-start]")).map(
      (node) => ({
        node,
        from: Number(node.dataset.wordStart),
        to: Number(node.dataset.wordEnd),
        left: 0,
        width: 0,
      }),
    );
    const labels = Array.from(root.querySelectorAll<HTMLElement>("[data-start]"));
    const positionAt = (pos: number) => {
      if (!timedWords.length)
        return Math.max(0, Math.min(1, (pos - start) / Math.max(1, end - start)));
      let progress = 0;
      for (const { from, to, left, width } of timedWords) {
        if (pos < from) break;
        progress = left + width * Math.min(1, (pos - from) / Math.max(1, to - from));
      }
      return Math.min(1, Math.max(0, progress));
    };
    const fit = () => {
      words.style.fontSize = "";
      const size = parseFloat(getComputedStyle(words).fontSize);
      if (words.scrollWidth > root.clientWidth)
        words.style.fontSize = (size * root.clientWidth) / words.scrollWidth + "px";
      const bounds = words.getBoundingClientRect();
      for (const word of timedWords) {
        const rect = word.node.getBoundingClientRect();
        word.left = (rect.left - bounds.left) / Math.max(1, bounds.width);
        word.width = rect.width / Math.max(1, bounds.width);
      }
      // Consecutive changes during a vocal rest can share an anchor.
      // Reserve horizontal room for the following labels in playback order.
      const width = words.clientWidth;
      const sizes = labels.map((label) => label.offsetWidth);
      const gap = neighbor ? 10 : Math.min(22, width * 0.025);
      const total = sizes.reduce((sum, cellWidth) => sum + cellWidth + gap, 0) - gap;
      const lanes = total > width ? 2 : 1;
      const remaining = [0, 0];
      const limits = sizes
        .map((_, i) => i)
        .reverse()
        .map((i) => {
          const lane = i % lanes;
          remaining[lane]! += sizes[i]!;
          const limit = width - remaining[lane]!;
          remaining[lane]! += gap;
          return limit;
        })
        .reverse();
      const edges = [0, 0];
      labels.forEach((label, i) => {
        const lane = i % lanes;
        const at = Number(label.dataset.start);
        const ratio = at <= start ? 0 : positionAt(at);
        const left = Math.max(edges[lane]!, Math.min(limits[i]!, ratio * width));
        label.style.left = left + "px";
        label.style.transform = lane ? "translateY(-95%)" : "";
        edges[lane] = left + sizes[i]! + gap;
      });
    };

    const paint = () => {
      const pos = clock?.getSnapshot().positionSamples ?? 0;
      const progress = positionAt(pos);
      root.style.setProperty("--sweep", progress * 100 + "%");
      for (const { node, from, to } of timedWords) {
        const fill = pos < from ? 0 : pos >= to ? 100 : (100 * (pos - from)) / (to - from);
        node.style.setProperty("--word-fill", fill + "%");
        if (pos >= from && pos < to) node.setAttribute("aria-current", "true");
        else node.removeAttribute("aria-current");
      }
      for (const label of labels) {
        const active = pos >= Number(label.dataset.start) && pos < Number(label.dataset.end);
        if (active !== label.hasAttribute("aria-current")) {
          if (active) label.setAttribute("aria-current", "true");
          else label.removeAttribute("aria-current");
        }
      }
    };
    const layout = () => {
      fit();
      if (!neighbor) paint();
    };
    const observer = new ResizeObserver(layout);
    observer.observe(root);
    layout();
    const unsubscribe = neighbor ? undefined : clock?.subscribe(paint);
    return () => {
      unsubscribe?.();
      observer.disconnect();
    };
  }, [clock, start, end, current, chords, neighbor]);

  if (neighbor && !current) return <div className="neighbor" aria-hidden />;
  const lyrics = current ? (
    <>
      {current.prefix}
      {current.tokens.map((token) => (
        <span
          key={token.id}
          data-word-start={token.startSample ?? undefined}
          data-word-end={token.endSample ?? undefined}
        >
          {token.text}
          {token.suffix}
        </span>
      ))}
    </>
  ) : (
    "Instrumental"
  );
  return (
    <div className={neighbor ? "neighbor" : "sing-line"} ref={surface}>
      <div className="sing-track">
        <div className="sing-chords">
          {changes.map((chord) => (
            <button
              key={chord.id}
              data-start={chord.startSample}
              data-end={chord.endSample}
              title={"Jump to " + chord.label}
              onClick={() => clock?.seek(Math.max(start, chord.startSample))}
            >
              {chord.label === "N" ? "–" : chord.label === "Unknown chord" ? "?" : chord.label}
            </button>
          ))}
        </div>
        {neighbor ? (
          <button
            className="neighbor-jump"
            aria-label={neighbor + " line: " + current?.text}
            disabled={!clock}
            onClick={() => clock?.seek(start)}
          >
            <span ref={text} className="neighbor-text">
              {lyrics}
            </span>
          </button>
        ) : (
          <>
            <span ref={text} className="sing-text">
              {lyrics}
            </span>
            <div className="sing-progress" />
          </>
        )}
      </div>
    </div>
  );
}
