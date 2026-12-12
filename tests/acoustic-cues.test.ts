import { expect, it } from "vitest";

import { detectAttacks, previewLine } from "../apps/desktop/src/renderer/acoustic-cues.ts";
import type { WorkspaceLyricLine } from "../apps/desktop/src/renderer/workspace-content.ts";

const line: WorkspaceLyricLine = {
  id: "line",
  text: "go go",
  prefix: "",
  state: "asserted",
  previewEligible: true,
  startSample: 0,
  endSample: 96000,
  tokens: ["a", "b"].map((id) => ({
    id,
    text: "go",
    suffix: " ",
    startSample: null,
    endSample: null,
    chordLabels: [],
  })),
};

it("uses separate audio attacks across a long rest, accounting for the source crop", async () => {
  const audio = new Float32Array(36000);
  for (const start of [2400, 14400, 31200]) {
    for (let i = 0; i < 1800; i++)
      audio[start + i] = 0.25 * Math.sin((2 * Math.PI * 500 * i) / 12000);
  }
  const peaks = await detectAttacks(audio);
  const preview = previewLine(line, peaks, 48000, 48000);
  expect(preview.tokens.map((t) => t.startSample)).toEqual([9600, 76800]);
  expect(preview.tokens[0]!.endSample).toBeLessThan(20000);
  expect(line.tokens[0]!.startSample).toBeNull();
  expect(
    previewLine({ ...line, previewEligible: false }, peaks, 48000, 48000).estimated,
  ).toBeUndefined();
});

it("does not invent word cues from line duration alone", async () => {
  const peaks = await detectAttacks(new Float32Array(24000));
  expect(previewLine(line, peaks, 48000, 0)).toBe(line);
  expect(previewLine(line, [{ time: 0.5, end: 1, strength: 1 }], 48000, 0)).toBe(line);
});
