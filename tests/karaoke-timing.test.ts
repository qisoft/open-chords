import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addLyricsDocument, parseProjectContract } from "@open-chords/domain";
import { it, expect, vi } from "vitest";

import {
  correctTiming,
  createKaraokeTiming,
  karaokeInput,
  saveTiming,
} from "../apps/desktop/src/main/karaoke-timing.ts";
import { withCorrectedWords } from "../apps/desktop/src/renderer/use-karaoke-timing.ts";
import { buildWorkspaceContent } from "../apps/desktop/src/renderer/workspace-content.ts";

function fixture() {
  const p = parseProjectContract(
    JSON.parse(
      readFileSync(
        new URL("../packages/testkit/contracts/v1/valid/project-envelope.json", import.meta.url),
        "utf8",
      ),
    ).payload,
  );
  return addLyricsDocument(
    p,
    { text: "[00:00.01]Hello hello\n[00:00.20]Hello again", language: "en", format: "lrc" },
    "lyrics_fusion",
  );
}
it("keeps the cache bound to the exact recording range and text, independently of chord presentation", async () => {
  const p = fixture();
  const input = karaokeInput(p, "audio", 0)!;
  expect(input).not.toBeNull();
  p.activeView!.presentation.transposeSemitones = 1;
  expect(karaokeInput(p, "audio", 0)?.key).toBe(input.key);
  expect(karaokeInput(p, "other", 0)?.key).not.toBe(input.key);
  expect(karaokeInput(p, "audio", 48000)?.key).not.toBe(input.key);
  const track = [
    [0.02, 0.1],
    [0.21, 0.29],
  ];
  const times = correctTiming(input, { w: track, vw: track, k: track, vk: track }, track);
  const dir = await mkdtemp(join(tmpdir(), "oc-timing-test-"));
  try {
    const path = join(dir, "karaoke-timing");
    await saveTiming(path, input, times);
    const stageAnalysisInput = vi.fn<() => Promise<never>>();
    const engine = createKaraokeTiming(dir, { stageAnalysisInput });
    expect(await engine.load(input, p.id, false)).toEqual({ state: "ready", times });
    expect(stageAnalysisInput).not.toHaveBeenCalled();
    await expect(
      saveTiming(path, input, [
        [1, 2, 5],
        [4, 6, 7],
      ]),
    ).rejects.toThrow("intervals");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("plays corrected words without replacing the source document or manual marks", () => {
  const p = fixture();
  const content = buildWorkspaceContent(p);
  const before = structuredClone(content);
  const adjusted = withCorrectedWords(
    content,
    [
      [1, 10, 40],
      [41, 50, 80],
    ],
    p.sampleRate,
  );
  expect(adjusted.lines[0]!.tokens.map((t) => t.startSample)).toEqual([1, 10]);
  expect(content).toEqual(before);
  content.lines[0]!.previewEligible = false;
  content.lines[0]!.tokens[0]!.startSample = 4;
  expect(
    withCorrectedWords(
      content,
      [
        [1, 10, 40],
        [41, 50, 80],
      ],
      p.sampleRate,
    ).lines[0]!.tokens[0]!.startSample,
  ).toEqual(4);
});
