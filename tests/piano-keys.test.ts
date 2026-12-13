import { chordDiagram } from "@open-chords/domain";
import { expect, it } from "vitest";

import { pianoKeys } from "../apps/desktop/src/renderer/piano-keys.ts";
it.each([
  ["B", 73],
  ["Bb", 72],
] as const)("shows both %s add9 and the separate bass", (root, ninth) => {
  const diagram = chordDiagram(
    {
      kind: "chord",
      root,
      quality: "major",
      additions: ["add9"],
      extensions: [],
      omissions: [],
      alterations: [],
      bass: "E",
    },
    "piano",
  );
  if (diagram.kind !== "piano") throw new Error("Missing piano diagram");
  const { notes, white, black } = pianoKeys(diagram);
  expect(notes).toContain(ninth);
  expect(notes).toContain(40);
  expect(notes.every((n) => white.includes(n) || black.includes(n))).toBe(true);
});
