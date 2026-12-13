/* oxlint-disable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions -- A named scroll region needs native keyboard scrolling. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { PlaybackClock } from "./playback-clock.ts";
import type { WorkspaceContent } from "./workspace-content.ts";

export function LyricsViewport({
  content,
  compact,
  rate,
  onLine,
  clock,
}: {
  content: WorkspaceContent;
  compact?: boolean;
  rate?: number;
  onLine?: ((id: string) => void) | undefined;
  clock: PlaybackClock | null;
}) {
  const [follow, setFollow] = useState(true);
  const viewportRef = useRef<HTMLElement>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const timed = useMemo(
    () =>
      [...content.lines, ...content.instrumentals].filter(
        (block) => block.startSample !== null && block.endSample !== null,
      ),
    [content],
  );
  const select = useCallback(
    (position: number) =>
      timed.find((block) => position >= block.startSample! && position < block.endSample!)?.id ??
      null,
    [timed],
  );
  const subscribe = useCallback(
    (listener: () => void) =>
      clock?.subscribeSelection(({ positionSamples }) => select(positionSamples), listener) ??
      (() => undefined),
    [clock, select],
  );
  const getSnapshot = useCallback(
    () => select(clock?.getSnapshot().positionSamples ?? 0),
    [clock, select],
  );
  const currentId = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    if (!follow || currentId === null) return;
    const viewport = viewportRef.current;
    const line = elements.current.get(currentId);
    if (viewport === null || line === undefined) return;
    const outer = viewport.getBoundingClientRect();
    const inner = line.getBoundingClientRect();
    if (inner.top >= outer.top && inner.bottom <= outer.bottom) return;
    viewport.scrollTo({
      top: viewport.scrollTop + inner.top - outer.top - viewport.clientHeight / 3,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }, [currentId, follow]);

  const blocks = useMemo(() => {
    let precedingTime = 0;
    return [
      ...content.lines.map((line) => {
        precedingTime = line.startSample ?? precedingTime;
        return { kind: "lyric" as const, value: line, order: precedingTime };
      }),
      ...content.instrumentals.map((section) => ({
        kind: "instrumental" as const,
        value: section,
        order: section.startSample,
      })),
    ].toSorted((left, right) => left.order - right.order);
  }, [content]);

  return (
    <>
      <button
        className="secondary-button lyrics-follow"
        type="button"
        aria-pressed={follow}
        onClick={() => setFollow(!follow)}
      >
        Follow lyrics
      </button>
      <section
        className="lyrics-viewport"
        aria-label="Lyrics viewport"
        tabIndex={0}
        ref={viewportRef}
        onWheel={() => setFollow(false)}
        onPointerDown={() => setFollow(false)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          const viewport = event.currentTarget;
          const next = {
            ArrowUp: viewport.scrollTop - 40,
            ArrowDown: viewport.scrollTop + 40,
            PageUp: viewport.scrollTop - viewport.clientHeight,
            PageDown: viewport.scrollTop + viewport.clientHeight,
            Home: 0,
            End: viewport.scrollHeight,
            " ": viewport.scrollTop + viewport.clientHeight * (event.shiftKey ? -1 : 1),
          }[event.key];
          if (next === undefined) return;
          // Native Home/End routing differs across macOS versions. Keep these
          // commands inside the focused lyrics viewport on every platform.
          event.preventDefault();
          setFollow(false);
          viewport.scrollTo({ top: next, behavior: "instant" });
        }}
      >
        {content.lines.length === 0 ? (
          <div className="instrumental-message">
            <strong>{compact ? "No lyrics found" : "Instrumental or no Reference Lyrics"}</strong>
            <p>Open the lyrics editor to add a text or search again.</p>
          </div>
        ) : null}
        {blocks.map((block) => (
          <div
            key={block.value.id}
            className="lyric-block"
            data-current={currentId === block.value.id ? "true" : undefined}
            aria-current={currentId === block.value.id ? "true" : undefined}
            ref={(element) => {
              if (element === null) elements.current.delete(block.value.id);
              else elements.current.set(block.value.id, element);
            }}
          >
            {compact && block.kind === "lyric" ? (
              <button
                className="lyric-line"
                disabled={!onLine && (block.value.startSample === null || !clock)}
                onClick={() => {
                  setFollow(true);
                  onLine?.(block.value.id);
                  if (block.value.startSample !== null) clock?.seek(block.value.startSample);
                }}
              >
                {rate && (
                  <time>
                    {block.value.startSample === null
                      ? "–"
                      : Math.floor(block.value.startSample / rate / 60) +
                        ":" +
                        String(Math.floor(block.value.startSample / rate) % 60).padStart(2, "0")}
                  </time>
                )}
                {block.value.text}
                {(block.value.needsReview || block.value.state === "low_confidence") && (
                  <small className="lyric-timing"> Timing needs review</small>
                )}
              </button>
            ) : block.kind === "lyric" ? (
              <>
                <fieldset
                  aria-label={block.value.text}
                  className="lyric-line"
                  lang={content.lyricsLanguage}
                >
                  {block.value.prefix}
                  {block.value.tokens.map((token) => (
                    <span className="lyric-token" key={token.id}>
                      <span className="word-chords">{token.chordLabels.join(" · ")}</span>
                      <span>
                        {token.text}
                        {token.suffix}
                      </span>
                    </span>
                  ))}
                </fieldset>
                <span className="lyric-timing">
                  {block.value.state === "untimed"
                    ? "Untimed"
                    : block.value.state === "low_confidence"
                      ? "Timing needs review"
                      : "Timed"}
                </span>
              </>
            ) : (
              <>
                <strong>{block.value.label} · chord section</strong>
                <p>{block.value.chordLabels.join(" · ")}</p>
              </>
            )}
            {(!compact || block.kind !== "lyric") && block.value.startSample !== null ? (
              <button
                type="button"
                className="quiet-button"
                aria-label={`Seek to ${block.kind === "lyric" ? block.value.text : block.value.label}`}
                onClick={() => clock?.seek(block.value.startSample!)}
              >
                Seek here
              </button>
            ) : null}
          </div>
        ))}
      </section>
    </>
  );
}
