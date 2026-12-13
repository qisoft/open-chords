import type { ChordDiagram } from "@open-chords/domain";
export function pianoKeys(shape: Extract<ChordDiagram, { kind: "piano" }>) {
  const notes = shape.bass === null ? shape.notes : [shape.bass, ...shape.notes];
  const low = Math.floor(Math.min(...notes) / 12) * 12;
  const high = Math.ceil((Math.max(...notes) + 1) / 12) * 12;
  const keys = Array.from({ length: high - low }, (_, i) => low + i);
  const white = keys.filter((n) => [0, 2, 4, 5, 7, 9, 11].includes(n % 12));
  const black = keys.filter((n) => !white.includes(n));
  return { notes, white, black };
}
