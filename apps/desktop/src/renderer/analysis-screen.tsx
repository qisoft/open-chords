import type { OpenChordsDesktopApi } from "@open-chords/contracts";
import { useEffect, useRef, useState } from "react";

const stages = {
  audio: "Getting audio from YouTube",
  project: "Saving the recording",
  chords: "Finding chords and timing",
  lyrics: "Looking for lyrics",
};
export function AnalysisScreen({
  api,
  onCancel,
  local = false,
}: {
  api: OpenChordsDesktopApi;
  onCancel: () => void;
  local?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [stage, setStage] = useState<keyof typeof stages>(local ? "chords" : "audio");
  useEffect(() => {
    if (local) return undefined;
    let current = true;
    let timer: number;
    const poll = async () => {
      try {
        const result = await api.youtube.perform({ type: "status" });
        if (current && result.type === "youtube.result" && result.songStage)
          setStage(result.songStage);
      } catch {
        /* Import remains authoritative if a status read fails. */
      }
      if (current) timer = window.setTimeout(() => void poll(), 450);
    };
    void poll();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, local]);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return undefined;
    let frame = 0;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const draw = (ms: number) => {
      const t = ms / 1000;
      ctx.clearRect(0, 0, 1440, 640);
      ctx.globalCompositeOperation = "lighter";
      const spectrum = ctx.createLinearGradient(0, 0, 1440, 0);
      ["#a681ff", "#ff7064", "#ffb65f", "#fff0c1", "#ffae62", "#ff725d", "#b188ff"].forEach(
        (color, index) => {
          const shift = index === 0 || index === 6 ? 0 : Math.sin(t * 1.6 + index) * 0.055;
          spectrum.addColorStop(index / 6 + shift, color);
        },
      );
      ctx.fillStyle = spectrum;
      for (let x = 0; x < 1440; x += 6) {
        const d = Math.abs(x - 720);
        const mix = 1 - (d / 720) ** 3;
        if (mix <= 0) continue;
        const amp =
          mix *
          (9 +
            120 * Math.pow(0.5 + 0.5 * Math.sin(d * 0.022 - t * 2), 3) +
            38 * Math.cos(x * 0.054 + t) ** 2 +
            95 * Math.exp(-((d / 125) ** 2)) * (0.64 + 0.36 * Math.cos(t * 3)));
        const center = 320 + mix * 22 * Math.sin(x * 0.019 - t);
        for (let y = 0; y < amp; y += 6) {
          ctx.globalAlpha = Math.min(1, 1.35 * mix) * (1 - (0.67 * y) / amp);
          ctx.fillRect(x, center + y, 3.8, 3.8);
          if (y) ctx.fillRect(x, center - y, 3.8, 3.8);
        }
      }
      if (!motion.matches) frame = requestAnimationFrame(draw);
    };
    draw(0);
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <dialog
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      className="analysis-screen"
      aria-label="Song analysis"
    >
      <div className="analysis-kicker">
        <span />
        Open Chords
      </div>
      <canvas width={1440} height={640} ref={canvas} aria-hidden="true" />
      <output>{stages[stage]}…</output>
      {!local && (
        <div className="analysis-steps" aria-hidden="true">
          {["Audio", "Library", "Chords", "Lyrics"].map((label, i) => (
            <span
              key={label}
              data-state={
                i === Object.keys(stages).indexOf(stage)
                  ? "now"
                  : i < Object.keys(stages).indexOf(stage)
                    ? "done"
                    : "next"
              }
            >
              {label}
            </span>
          ))}
        </div>
      )}
      <button className="analysis-cancel" onClick={onCancel}>
        Cancel
      </button>
    </dialog>
  );
}
