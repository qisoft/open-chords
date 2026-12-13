import { fifthStringShapes, pianoDiagramPack, stringDiagramPacks } from "./diagram-packs.ts";
import { pitchClassNumber } from "./presentation.ts";
import { ChordValueSchema, type ChordValue } from "./schema.ts";

export type ChordDiagram =
  | { kind: "unavailable"; reason: string }
  | { kind: "strings"; packId: string; tuning: number[]; frets: number[]; barre: number | null }
  | { kind: "piano"; packId: string; notes: number[]; bass: number | null };

export function chordDiagram(
  rawValue: ChordValue,
  instrument: "guitar" | "ukulele" | "piano",
): ChordDiagram {
  const value = ChordValueSchema.parse(rawValue);
  if (value.kind === "no_chord") return { kind: "unavailable", reason: "N — no chord to play." };
  const unavailable = {
    kind: "unavailable",
    reason: "No diagram in this pack; the full chord symbol is retained.",
  } as const;
  if (value.alterations.length || value.omissions.length) return unavailable;
  const add9 =
    value.quality === "major" &&
    value.additions.length === 1 &&
    value.additions[0] === "add9" &&
    !value.extensions.length;
  if (value.additions.length && !add9) return unavailable;
  const seventh = value.extensions.length === 1 && value.extensions[0] === "7";
  const dominant = value.quality === "major" && seventh;
  const suspended = value.quality === "sus4" && seventh;
  if (value.extensions.length && !dominant && !suspended) return unavailable;
  const quality = add9 ? "add9" : dominant ? "dominant7" : suspended ? "sevenSus4" : value.quality;
  const root = pitchClassNumber(value.root);
  if (instrument === "piano") {
    const intervals = pianoDiagramPack.intervals[quality];
    return {
      kind: "piano",
      packId: pianoDiagramPack.id,
      notes: intervals.map((interval) => 48 + root + interval),
      bass: value.bass === undefined ? null : 36 + pitchClassNumber(value.bass),
    };
  }
  const pack = stringDiagramPacks[instrument];
  if (
    quality !== "major" &&
    quality !== "minor" &&
    quality !== "major7" &&
    quality !== "minor7" &&
    quality !== "sus4" &&
    quality !== "sevenSus4" &&
    quality !== "add9" &&
    quality !== "dominant7"
  )
    return unavailable;
  const offset = (root - pack.root + 12) % 12;
  const fromA = (root - 9 + 12) % 12;
  const useA = instrument === "guitar" && fromA < offset;
  const shape = useA ? { frets: fifthStringShapes[quality], barre: 0 } : pack.shapes[quality];
  const shift = useA ? fromA : offset;
  const frets = shape.frets.map((fret) => (fret < 0 ? fret : fret + shift));
  if (value.bass !== undefined) {
    const sounding = frets.flatMap((fret, index) => (fret < 0 ? [] : [pack.tuning[index]! + fret]));
    if (Math.min(...sounding) % 12 !== pitchClassNumber(value.bass)) return unavailable;
  }
  return {
    kind: "strings",
    packId: pack.id,
    tuning: [...pack.tuning],
    frets,
    barre: shape.barre + shift === 0 ? null : shape.barre + shift,
  };
}
