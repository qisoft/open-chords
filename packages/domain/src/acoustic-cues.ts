// A display-only fallback for line-synced lyrics. Track changes in the vocal
// bands, suppress steady accompaniment and keep the original document intact.
export type Attack = { time: number; strength: number; end: number };
const rate = 12000;
const hop = rate / 100;

export async function detectAttacks(
  samples: Float32Array,
  signal?: AbortSignal,
): Promise<Attack[]> {
  const count = Math.floor(samples.length / hop);
  const flux = new Float32Array(count);
  const power = new Float32Array(count);
  // A bank of low-pass filters; differences isolate adjacent bands.
  const filters = [250, 500, 900, 1600, 2700, 4300].map(
    (f) => 1 - Math.exp((-2 * Math.PI * f) / rate),
  );
  const lp = new Float64Array(filters.length);
  const energy = new Float64Array(filters.length);
  const baseline = new Float64Array(filters.length);
  for (let frame = 0; frame < count; frame++) {
    // Give playback, seeks and cancellation a chance to run on long tracks.
    if (frame && frame % 2000 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
    }
    energy.fill(0);
    for (let i = frame * hop; i < (frame + 1) * hop; i++) {
      const sample = samples[i]!;
      for (let j = 0; j < filters.length; j++) {
        lp[j]! += filters[j]! * (sample - lp[j]!);
        if (j) energy[j]! += (lp[j]! - lp[j - 1]!) ** 2;
      }
    }
    for (let j = 1; j < filters.length; j++) {
      const value = Math.sqrt(energy[j]! / hop);
      power[frame]! += value;
      flux[frame]! += Math.max(0, Math.log((value + 0.0005) / (baseline[j]! + 0.0005)));
      baseline[j]! += 0.23 * (value - baseline[j]!);
    }
  }
  const attacks: Attack[] = [];
  let lastSound = -1;
  for (let i = count - 1; i >= 0; i--) {
    if (power[i]! < 0.001) {
      lastSound = -1;
      continue;
    }
    if (lastSound < 0) lastSound = i;
    const value = flux[i]!;
    if (value < 0.45 || value <= (flux[i - 1] ?? 0) || value < (flux[i + 1] ?? 0)) continue;
    const attack = { time: i / 100, strength: Math.log1p(value), end: (lastSound + 1) / 100 };
    const next = attacks.at(-1);
    if (next && next.time - attack.time < 0.08) {
      if (next.strength < attack.strength) attacks[attacks.length - 1] = attack;
    } else attacks.push(attack);
  }
  return attacks.reverse();
}

type CueLine = {
  startSample: number | null;
  endSample: number | null;
  previewEligible?: boolean;
  tokens: { startSample: number | null; endSample: number | null }[];
};
export function previewLine<T extends CueLine>(
  line: T,
  attacks: Attack[],
  sampleRate: number,
  offset: number,
): T & { estimated?: boolean } {
  if (
    !line.previewEligible ||
    line.startSample === null ||
    line.endSample === null ||
    !line.tokens.length
  )
    return line;
  const start = (line.startSample + offset) / sampleRate;
  const end = (line.endSample + offset) / sampleRate;
  const n = line.tokens.length;
  if (end - start > 30 || n > 64) return line;
  const peaks = attacks.filter((p) => p.time >= start && p.time < end - 0.04);
  if (peaks.length < n) return line;
  // Find a monotonic path through actual attacks. Penalize tightly clustered
  // transients, but allow a sustained vowel or silence before the next word.
  const spacing = Math.min(0.32, (end - start) / n);
  const parents: number[][] = [];
  let scores = peaks.map((p) => p.strength - 10 * (p.time - start));
  for (let word = 1; word < n; word++) {
    const parent: number[] = [];
    const next = peaks.map((peak, i) => {
      let best = -Infinity;
      for (let j = word - 1; j < i; j++) {
        const prev = peaks[j]!;
        const gap = peak.time - prev.time;
        if (gap < 0.095) continue;
        const ratio = Math.min(gap, prev.end - prev.time + 0.12) / spacing;
        const score =
          scores[j]! +
          peak.strength -
          4 * Math.max(0, 1 - ratio) ** 2 -
          0.65 * Math.max(0, ratio - 1.6);
        if (score > best) {
          best = score;
          parent[i] = j;
        }
      }
      return best;
    });
    parents.push(parent);
    scores = next;
  }
  const best = Math.max(...scores);
  if (!Number.isFinite(best)) return line;
  let index = scores.indexOf(best);
  const chosen = [peaks[index]!];
  for (const parent of parents.reverse()) {
    index = parent[index]!;
    chosen.unshift(peaks[index]!);
  }
  const sample = (seconds: number) => Math.round(seconds * sampleRate) - offset;
  return {
    ...line,
    estimated: true,
    tokens: line.tokens.map((token, i) => {
      const peak = chosen[i]!;
      return {
        ...token,
        startSample: sample(peak.time),
        endSample: sample(Math.min(peak.end, chosen[i + 1]?.time ?? end, peak.time + 1.1)),
      };
    }),
  };
}
