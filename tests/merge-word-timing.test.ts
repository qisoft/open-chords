import { expect, it } from "vitest";

import { mergeWordTiming, type TimingLine } from "../packages/domain/src/merge-word-timing.ts";
function row(s: number): TimingLine {
  const w = [s + 1.5, s + 2, s + 2.6];
  const k = w.map((t) => t - 0.1);
  return { s, e: s + 3, w, k, vw: [...w], vk: [...k], base: [s, s + 0.5, s + 1] };
}
it("corrects a recording offset and rejects a run of early repeated lyrics", () => {
  const lines = Array.from({ length: 10 }, (_, i) => row(3 * i));
  for (const line of lines.slice(-3)) {
    line.k = line.k.map((t) => t! - 5);
    line.vw = line.vw.map((t) => t! + 3);
    line.vk = line.vk.map((t) => t! - 4);
  }
  const { shift, result } = mergeWordTiming(lines);
  expect(shift).toBeCloseTo(1.45);
  for (const i of [7, 8, 9]) expect(result[i]!.map((p) => p.time)).toEqual(lines[i]!.w);
});
it("keeps a missing middle word in its slot, and never jumps to a later chorus", () => {
  const lines = [row(0), row(3), row(6)];
  lines[1]!.vw = [4.5, 12, 16];
  lines[1]!.k = [4.4, null, 11];
  const { result } = mergeWordTiming(lines);
  expect(result[1]!.slice(0, 2).map((p) => p.time)).toEqual([4.4, 5]);
  expect([5.5, 5.6]).toContain(result[1]![2]!.time);
  const times = result.flat().map((p) => p.time);
  expect(times.slice(1).every((t, i) => t > times[i]!)).toBe(true);
});
it("rejects a shortened transcript or an impossible path rather than shifting later words", () => {
  const line = row(0);
  expect(() => mergeWordTiming([{ ...line, k: [1] }])).toThrow(/grid/);
  const missing = [1, null, 2];
  expect(() =>
    mergeWordTiming([{ ...line, w: missing, vw: missing, k: missing, vk: missing }]),
  ).toThrow(/word 2/);
});

it("backtracks across an early line when the fourth word would reverse time", () => {
  const anchor = (s: number) => {
    const a = [s];
    return { s, e: s + 3, w: a, k: a, vw: a, vk: a, base: a };
  };
  const line = {
    s: 354.3,
    e: 363.2,
    base: [NaN, NaN, NaN, NaN, NaN],
    w: [355.3, 356.5, 356.92, 364.18, 376.86],
    k: [352.692, 352.812, 352.912, 356.052, 356.212],
    vw: [348.02, 349.62, 350.04, 351.26, 351.66],
    vk: [295.152, 295.212, 295.332, 295.392, 295.472],
  };
  const { result } = mergeWordTiming([anchor(349.6), line, anchor(363.2)]);
  expect(result[1]!.map((step) => step.time)).toEqual(line.k);
  expect(result[2]![0]!.time).toBe(363.2);
});
it("does not rescue an occurrence by stealing words from the next chorus", () => {
  const late = [10, 11, 12];
  expect(() => mergeWordTiming([{ ...row(0), w: late, k: late, vw: late, vk: late }])).toThrow(
    /word 1/,
  );
});
