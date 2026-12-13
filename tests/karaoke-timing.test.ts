import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addLyricsDocument, parseProjectContract } from "@open-chords/domain";
import { it, expect, vi } from "vitest";

import { ALIGNMENT_PACKS } from "../apps/desktop/src/main/alignment-packs.ts";
import { openAlignmentService } from "../apps/desktop/src/main/alignment-service.ts";
import { withCpuWork } from "../apps/desktop/src/main/cpu-work.ts";
import { FusionStore } from "../apps/desktop/src/main/fusion-store.ts";
import {
  readEngineResult,
  correctTiming,
  createKaraokeTiming,
  karaokeInput,
  saveTiming,
} from "../apps/desktop/src/main/karaoke-timing.ts";
import { LocalMediaService } from "../apps/desktop/src/main/local-media.ts";
import { openModelStore } from "../apps/desktop/src/main/model-store.ts";
import { openNetworkMode } from "../apps/desktop/src/main/network-mode.ts";
import { openProjectLibrary } from "../apps/desktop/src/main/project-library.ts";
import { parseSidecarSessionResult } from "../apps/desktop/src/main/sidecar-session.ts";
import { withCorrectedWords } from "../apps/desktop/src/renderer/use-karaoke-timing.ts";
import {
  karaokeLines,
  buildWorkspaceContent,
} from "../apps/desktop/src/renderer/workspace-content.ts";
import { goldenRecords } from "./support/editor-fixture.ts";

function fixture(text = "[00:00.01]Hello hello\n[00:00.20]Hello again") {
  const p = parseProjectContract(
    JSON.parse(
      readFileSync(
        new URL("../packages/testkit/contracts/v1/valid/project-envelope.json", import.meta.url),
        "utf8",
      ),
    ).payload,
  );
  return addLyricsDocument(p, { text, language: "en", format: "lrc" }, "lyrics_fusion");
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

it("rejects oversized worker artifacts in place before reading the audio prior", async () => {
  const root = await mkdtemp(join(tmpdir(), "oc-worker-size-"));
  try {
    const input = karaokeInput(fixture(), "audio", 0)!;
    const artifact = parseSidecarSessionResult({
      type: "result",
      sequence: 1,
      nonce: "nonce",
      jobId: "job",
      requestId: "req",
      artifact: {
        path: "alignment-result.json",
        byteSize: 2,
        sha256: createHash("sha256").update("{}").digest("hex"),
      },
    }).artifact;
    await writeFile(join(root, artifact.path), "{}x");
    await expect(
      readEngineResult(root, input, new AbortController().signal, artifact),
    ).rejects.toThrow("bounded file");
    await expect(
      readEngineResult(root, input, new AbortController().signal, {
        ...artifact,
        byteSize: 3 * 1024 * 1024,
      }),
    ).rejects.toThrow("artifact");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function lifecycle(stateRoot: string) {
  const library = await openProjectLibrary({ stateRoot });
  const media = new LocalMediaService({ library, pickFile: async () => null });
  const modelStore = await openModelStore({
    stateRoot,
    packs: [],
    runtime: ALIGNMENT_PACKS[0]!.runtime,
  });
  const project = fixture();
  const snapshot = JSON.parse(
    readFileSync(
      new URL("../packages/testkit/contracts/v1/valid/project-envelope.json", import.meta.url),
      "utf8",
    ),
  );
  await library.createProject({
    envelope: { ...snapshot, payload: project },
    records: goldenRecords(),
  });
  const source = Promise.withResolvers<Awaited<ReturnType<typeof media.getAnalysisSource>>>();
  const pending = Promise.withResolvers<void>();
  vi.spyOn(media, "getAnalysisSource").mockImplementation(() => {
    pending.resolve();
    return source.promise;
  });
  const fusion = await FusionStore.open(
    stateRoot,
    await openNetworkMode(stateRoot),
    stateRoot,
    {
      platform: process.platform,
      arch: process.arch,
      sha: "a".repeat(64),
      worker: "test",
      bytes: 1,
    },
    [],
  );
  if (!fusion) throw Error("Missing test Fusion store");
  fusion.info.state = "ready";
  const service = await openAlignmentService({
    fusion,
    containment: { root: stateRoot, hash: "a".repeat(64) },
    stateRoot,
    packs: [],
    runtimeManifestHash: "a".repeat(64),
    library,
    media,
    modelStore,
    worker: async () => {
      throw Error("unexpected worker");
    },
  });
  const action = {
    type: "karaoke" as const,
    projectId: project.id,
    lyricsDocumentId: project.activeView!.lyricsDocumentId!,
    alignmentId: project.activeView!.lyricsAlignmentId!,
    retry: false,
  };
  return { service, action, source, pending, fusion };
}
it.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
  "requires explicit retry of queued karaoke work after waking",
  async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "oc-retry-"));
    try {
      const { service, action, source, fusion } = await lifecycle(stateRoot);
      const gate = Promise.withResolvers<void>();
      const busy = withCpuWork(new AbortController().signal, () => gate.promise);
      try {
        source.resolve({ canonicalAudioFingerprint: "audio", sourceSnapshotId: "source" });
        await expect(service.perform(action)).resolves.toMatchObject({
          karaoke: { state: "queued" },
        });
        await service.setSuspended(true);
        await service.setSuspended(false);
        await expect(service.perform(action)).resolves.toMatchObject({
          karaoke: { state: "failed" },
        });
        await expect(service.perform({ ...action, retry: true })).resolves.toMatchObject({
          karaoke: { state: "queued" },
        });
      } finally {
        await service.dispose();
        gate.resolve();
        await busy;
        await fusion.close();
      }
    } finally {
      await rm(stateRoot, { recursive: true, force: true });
    }
  },
);

it.each(["sleep", "dispose"])("invalidates pending karaoke lookups across %s", async (mode) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "oc-lifecycle-"));
  try {
    const { service, action, source, pending, fusion } = await lifecycle(stateRoot);
    const request = service.perform(action);
    await pending.promise;
    if (mode === "dispose") await service.dispose();
    else {
      await service.setSuspended(true);
      await service.setSuspended(false);
    }
    source.resolve({ canonicalAudioFingerprint: "audio", sourceSnapshotId: "source" });
    await expect(request).rejects.toMatchObject({ code: "busy" });
    if (mode !== "dispose") await service.dispose();
    await fusion.close();
  } finally {
    await rm(stateRoot, { recursive: true, force: true });
  }
});
it("protects a manually moved line from cached word marks across undo and redo", () => {
  const p = fixture();
  const active = p.activeView!;
  const layer = p.editLayers.find((item) => item.id === active.editLayerId)!;
  const originalPosition = active.editHistoryPosition;
  const line = buildWorkspaceContent(p).lines[0]!;
  layer.transactions.splice(originalPosition, layer.transactions.length, {
    id: "transaction_move_line",
    parentTransactionId: layer.transactions[originalPosition - 1]?.id ?? null,
    operations: [
      {
        type: "set_lyrics_line_timing",
        lineId: line.id,
        alignmentId: active.lyricsAlignmentId!,
        timing: {
          state: "matched",
          startSample: 800,
          endSample: 8000,
          assertion: { state: "asserted", reasonCodes: ["user_authored"], evidence: [] },
        },
      },
    ],
  });
  for (const position of [originalPosition + 1, originalPosition, originalPosition + 1]) {
    active.editHistoryPosition = position;
    const content = buildWorkspaceContent(parseProjectContract(p));
    const result = withCorrectedWords(
      content,
      [
        [1, 10, 40],
        [10000, 11000, 12000],
      ],
      p.sampleRate,
    );
    expect(result.lines[0]!.startSample).toBe(position === originalPosition ? 1 : 800);
  }
});

it("propagates a manual boundary through conflicting automatic neighbors", () => {
  const content = buildWorkspaceContent(fixture());
  const line = content.lines[0]!;
  content.lines = [0, 1, 2].map((n) => ({
    ...line,
    id: String(n),
    startSample: n * 300,
    endSample: (n + 1) * 300,
    previewEligible: n < 2,
  }));
  const playback = withCorrectedWords(
    content,
    [
      [100, 200, 400],
      [400, 510, 700],
      [700, 810, 900],
    ],
    100,
  );
  content.lines[1] = { ...line, previewEligible: false, startSample: null, endSample: null };
  content.lines[2] = { ...line, previewEligible: false, startSample: 350, endSample: 900 };
  const skipped = withCorrectedWords(
    content,
    [
      [100, 200, 400],
      [410, 420, 430],
      [700, 810, 900],
    ],
    100,
  );
  expect(skipped.lines[0]!.endSample).toBe(300);
  expect(playback.lines.map((l) => [l.startSample, l.endSample])).toEqual([
    [0, 300],
    [300, 600],
    [600, 900],
  ]);
});

it("detects the singing language independently of section labels", () => {
  const project = fixture(
    "[00:00.01][\u041f\u0440\u0438\u043f\u0435\u0432]\n[00:00.20]Hello hello",
  );
  const doc = project.lyricsDocuments.at(-1)!;
  doc.language = "und";
  expect(karaokeInput(project, "audio", 0)?.language).toBe("en");
  doc.language = "ru";
  expect(karaokeInput(project, "audio", 0)?.language).toBe("ru");
});

it("leaves annotations out of both timing engines without moving adjacent results", async () => {
  const p = fixture("[00:00.01]Hello hello\n[00:00.15][Chorus]\n[00:00.20]Hello again");
  const input = karaokeInput(p, "audio", 0)!;
  expect(input.lines.map((l) => l.words)).toEqual([
    ["Hello", "hello"],
    ["Hello", "again"],
  ]);
  expect(buildWorkspaceContent(p).lines.map((l) => !!l.previewEligible)).toEqual([
    true,
    false,
    true,
  ]);
  const dir = await mkdtemp(join(tmpdir(), "oc-annotation-test-"));
  try {
    await saveTiming(join(dir, "karaoke-timing"), input, [
      [1, 2, 3],
      [10, 11, 12],
    ]);
    const engine = createKaraokeTiming(dir, { stageAnalysisInput: vi.fn<() => Promise<never>>() });
    expect(await engine.load(input, p.id, false)).toEqual({
      state: "ready",
      times: [[1, 2, 3], [], [10, 11, 12]],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("respects manual gaps and neighboring line boundaries when inferring cues", () => {
  const [line] = buildWorkspaceContent(fixture()).lines;
  const derived = {
    ...line!,
    startSample: null,
    endSample: null,
    tokens: [{ ...line!.tokens[0]!, startSample: 10, endSample: 30 }],
  };
  expect(karaokeLines([derived])).toHaveLength(1);
  expect(karaokeLines([{ ...derived, manuallyUntimed: true }])).toHaveLength(0);
  const boundary = { ...line!, startSample: 20, endSample: 40 };
  expect(karaokeLines([derived, boundary])).toEqual([boundary]);
  expect(karaokeLines([boundary, derived])).toEqual([boundary]);
});
