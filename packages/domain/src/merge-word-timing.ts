// Inputs are seconds on the same recording, indexed by lyric occurrence (not
// spelling). A missing word must keep its slot. Never zip compressed transcripts.
export type TimingLine = {
  s: number;
  e: number;
  base: number[];
  w: (number | null)[];
  k: (number | null)[];
  vw: (number | null)[];
  vk: (number | null)[];
};
const lanes = ["w", "k", "vw", "vk"] as const;
type Lane = (typeof lanes)[number];
type Step = { time: number; source: Lane; cost: number; previous: Step | null };
function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[mid]! + sorted[sorted.length - 1 - mid]!) / 2 : 0;
}
const finite = (x: number | null | undefined): x is number =>
  typeof x === "number" && Number.isFinite(x) && x >= 0;

// Choose a single ordered path. In particular, a repeated chorus cannot make
// the last word of a verse consume the first word of the next verse.
export function mergeWordTiming(lines: TimingLine[]) {
  const offsets: number[] = [];
  for (const line of lines) {
    if (
      !(line.s >= 0 && line.e > line.s) ||
      !line.base.length ||
      lanes.some((k) => line[k].length !== line.base.length)
    )
      throw new Error("Invalid lyric occurrence grid");
    const starts = lanes.map((k) => line[k][0]).filter(finite);
    if (starts.length) offsets.push(median(starts) - line.s);
  }
  const shift = offsets.length >= 3 ? median(offsets) : 0;
  // Preserve every successful strict alignment. A late line timestamp can
  // exclude a whole prefix, making a later word impossible. Reconsider the
  // earlier choices together, never interpolate or relax word ordering.
  return orderedPath(lines, shift, false) ?? orderedPath(lines, shift, true)!;
}

function orderedPath(lines: TimingLine[], shift: number, recover: boolean) {
  let frontier: Step[] = [];
  for (const [i, line] of lines.entries()) {
    const start = line.s + shift;
    const end = Math.min(line.e, lines[i + 1]?.s ?? Infinity) + shift;
    const width = Math.max(0.1, end - start);
    const spacing = Math.min(0.32, width / line.base.length);
    for (let j = 0; j < line.base.length; j++) {
      const choices: Step[] = [];
      for (const source of lanes) {
        const time = line[source][j];
        const first = line[source][0];
        if (!finite(time)) continue;
        const outside = Math.max(0, start - 0.85 - time, time - end - 0.55);
        if (outside > 0) {
          if (!recover) continue;
          // Keep the search local even when a neighbouring chorus repeats.
          const early = Math.min(2.5, (line.s - (lines[i - 1]?.s ?? 0)) * 0.5);
          const next = lines[i + 1];
          const late = next ? Math.min(2.5, (next.e - next.s) * 0.5) : 2.5;
          if (time < start - early || time > end + late) continue;
        }
        // Discount an entire path when its first word slipped to a different
        // line. The old attack detector is only a weak, offset-corrected prior.
        let cost = finite(first) ? Math.min(5, Math.max(0, Math.abs(first - start) - 0.38) * 5) : 1;
        if (outside > 0) cost += 8 + outside * 4;
        if (j && time > end - 0.2) cost += Math.max(0, time - end + 0.2) * 3;
        if (!j) cost += Math.abs(time - start) * 1.3;
        const prior = line.base[j];
        if (finite(prior)) cost += 0.32 * Math.min(2, Math.abs(time - prior - shift));
        if (source.startsWith("v")) cost += 0.26;
        for (const other of lanes) {
          const t = line[other][j],
            head = line[other][0];
          if (!finite(t) || (finite(head) && Math.abs(head - start) > 0.85)) continue;
          // Prefer the earlier attack only when independently supported nearby.
          const distance = Math.abs(time - t);
          const weight = other.startsWith("v") ? 0.65 : 1;
          cost -= weight * Math.max(0, 1 - distance / 0.35);
          if (t < time && distance <= 0.24) cost += weight * distance * 2;
          if (t < time - 0.24 && t >= start - 0.45 && t <= end && other === "w")
            cost += Math.min(0.85, distance * 0.85);
        }
        let best = frontier.length ? Infinity : 0,
          previous: Step | null = null;
        for (const prev of frontier) {
          const gap = time - prev.time;
          if (gap < 0.05999) continue;
          let transition = prev.source === source ? 0 : 0.08;
          if (j)
            transition += Math.max(0, gap - 1.05) * 1.5 + Math.max(0, spacing * 0.52 - gap) * 6;
          if (prev.cost + transition < best) {
            best = prev.cost + transition;
            previous = prev;
          }
        }
        if (Number.isFinite(best)) choices.push({ time, source, cost: cost + best, previous });
      }
      if (!choices.length && !recover) return undefined;
      if (!choices.length) throw new Error(`No ordered evidence at line ${i + 1}, word ${j + 1}`);
      frontier = choices;
    }
  }
  let step: Step | null = frontier.toSorted((a, b) => a.cost - b.cost)[0] ?? null;
  const result = lines.map((l) => new Array<{ time: number; source: Lane }>(l.base.length));
  for (let i = result.length - 1; i >= 0; i--)
    for (let j = result[i]!.length - 1; j >= 0; j--) {
      if (!step) throw new Error("Incomplete alignment");
      result[i]![j] = { time: step.time, source: step.source };
      step = step.previous;
    }
  return { shift, result };
}
