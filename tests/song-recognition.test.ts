import { existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { monoPcmWav } from "@open-chords/testkit/media";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  prepareAlignmentWorkspace,
  recoverAlignmentWorkspaces,
} from "../apps/desktop/src/main/alignment-worker.ts";
import { CpuWorkCleanupFailure, withCpuWork } from "../apps/desktop/src/main/cpu-work.ts";
import { LocalAnalysisService } from "../apps/desktop/src/main/local-analysis.ts";
import {
  LocalMediaService,
  nodeLocalMediaFileSystem,
} from "../apps/desktop/src/main/local-media.ts";
import { openProjectLibrary } from "../apps/desktop/src/main/project-library.ts";
import * as sidecar from "../apps/desktop/src/main/sidecar-session.ts";
import { recognizeChords } from "../apps/desktop/src/main/song-recognition.ts";

let stateRoot: string;
let failCleanup = false;
const runtime = {
  runtimeRoot: "runtime",
  runtimeManifestHash: "a".repeat(64),
  containmentRoot: "containment",
  containmentManifestHash: "b".repeat(64),
};

vi.mock("../apps/desktop/src/main/sidecar-containment-integrity.ts", () => ({
  verifyContainmentRuntime: () => ({ helperPath: "helper" }),
}));
vi.mock("../apps/desktop/src/main/sidecar-runtime-integrity.ts", () => ({
  verifyPackagedSidecarRuntime: () => ({
    runtimeRoot: join(stateRoot, "runtime"),
    executablePath: join(stateRoot, "runtime", "engine"),
  }),
}));
vi.mock("../apps/desktop/src/main/packaged-sidecar-proof-workspace.ts", () => {
  function cleanupPackagedWorkspace(_platform: string, _helper: string, id: string) {
    if (failCleanup) throw Error("workspace busy");
    rmSync(join(stateRoot, "native", id), { recursive: true, force: true });
  }
  return {
    cleanupPackagedWorkspace,
    preparePackagedWorkspace(platform: string, helper: string, runtimeRoot: string, id: string) {
      if (!existsSync(join(stateRoot, "alignment-workspaces", id)))
        throw Error("missing pre-allocation marker");
      const workspace = join(stateRoot, "native", id);
      mkdirSync(workspace, { recursive: true });
      return {
        workspace,
        runtimeRoot,
        windowsProfile: "test",
        cleanup: () => cleanupPackagedWorkspace(platform, helper, id),
      };
    },
  };
});

beforeEach(async () => {
  stateRoot = await realpath(await mkdtemp(join(tmpdir(), "oc-recognition-")));
  if (process.platform !== "win32" && process.platform !== "darwin")
    vi.stubGlobal(
      "process",
      new Proxy(process, {
        get: (target, key) => (key === "platform" ? "darwin" : Reflect.get(target, key)),
      }),
    );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  failCleanup = false;
  await rm(stateRoot, { recursive: true, force: true });
});

it("journals a song workspace before staging and removes it on failure", async () => {
  const library = await openProjectLibrary({ stateRoot });
  const media = new LocalMediaService({ library, pickFile: async () => null });
  vi.spyOn(LocalAnalysisService, "open").mockImplementation(async ({ workspaceRoot }) => {
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(workspaceRoot, "source-media"), "private");
    expect(await readdir(join(stateRoot, "alignment-workspaces"))).toEqual(
      await readdir(join(stateRoot, "native")),
    );
    throw Error("staging failed");
  });
  await expect(
    recognizeChords(
      { stateRoot, library, runtime, signal: new AbortController().signal },
      "test",
      media,
    ),
  ).rejects.toThrow("staging failed");
  expect(await readdir(join(stateRoot, "alignment-workspaces"))).toEqual([]);
  expect(await readdir(join(stateRoot, "native"))).toEqual([]);
});

it("recovers an interrupted recording and retains its marker until cleanup succeeds", async () => {
  const { prepared, marker } = await prepareAlignmentWorkspace(
    stateRoot,
    "darwin",
    "helper",
    "runtime",
  );
  const input = join(prepared.workspace, "attempts", "a-123", "input");
  await mkdir(input, { recursive: true });
  const source = join(input, "source-media");
  await writeFile(source, "private");
  failCleanup = true;
  await expect(recoverAlignmentWorkspaces({ stateRoot, ...runtime })).rejects.toThrow(
    "workspace busy",
  );
  expect(existsSync(marker)).toBe(true);
  expect(existsSync(source)).toBe(true);
  failCleanup = false;
  await recoverAlignmentWorkspaces({ stateRoot, ...runtime });
  expect(existsSync(prepared.workspace)).toBe(false);
  expect(existsSync(marker)).toBe(false);
});

async function recordingFixture() {
  const library = await openProjectLibrary({ stateRoot });
  const source = join(stateRoot, "input.wav");
  const media = new LocalMediaService({ library, pickFile: async () => source });
  media.activateGeneration("generation_test");
  async function create(n: number) {
    await writeFile(source, monoPcmWav(Array.from({ length: 48000 }, () => n)));
    const selected = await media.pickLocalFile("generation_test");
    if (selected.kind !== "selected") throw Error("not selected");
    return (
      await media.createProject({
        capabilityId: selected.capabilityId,
        generationId: "generation_test",
        startSourceSample: 0,
        endSourceSample: 48000,
      })
    ).projectId;
  }
  const first = await create(0);
  const controller = new AbortController();
  const options = { stateRoot, library, runtime, signal: controller.signal };
  return { first, source, media, options, create, controller };
}
function fakeClient(code: sidecar.SidecarSessionErrorCode) {
  const runSession = vi.fn<sidecar.SidecarClient["runSession"]>(async () => {
    throw new sidecar.SidecarSessionError(code, "probe");
  });
  vi.spyOn(sidecar, "createPromiseSidecarClient").mockReturnValue({
    runSession,
    dispose: async () => undefined,
  });
  return runSession;
}

it("waits for interrupted WAV verification before removing a song workspace", async () => {
  const { first, media, options, controller } = await recordingFixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const open = nodeLocalMediaFileSystem.open.bind(nodeLocalMediaFileSystem);
  const closed = vi.fn<() => void>();
  const reads = vi.fn<() => void>();
  const staging = vi.spyOn(media, "stageAnalysisInput");
  vi.spyOn(nodeLocalMediaFileSystem, "open").mockImplementation(async (path, flags) => {
    const handle = await open(path, flags);
    return {
      stat: (opts) => handle.stat(opts),
      async read(...args) {
        reads();
        started.resolve();
        await release.promise;
        return handle.read(...args);
      },
      async close() {
        closed();
        await handle.close();
      },
    };
  });
  const launched = fakeClient("remote_failure");
  const pending = recognizeChords(options, first, media).then(
    () => null,
    (error: unknown) => error,
  );
  await started.promise;
  controller.abort();
  const state = join(stateRoot, "song-analysis", first, "analysis-jobs/state.json");
  try {
    // The durable intent is visible before fsync and delivery of the abort signal.
    await expect.poll(() => staging.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(await readFile(state, "utf8")).toContain('"cancelling"');
    expect(await readdir(join(stateRoot, "alignment-workspaces"))).toHaveLength(1);
    expect(await readdir(join(stateRoot, "native"))).toHaveLength(1);
  } finally {
    release.resolve();
  }
  expect(await pending).toBeInstanceOf(Error);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(closed).toHaveBeenCalledOnce();
  expect(launched).not.toHaveBeenCalled();
  expect(await readdir(join(stateRoot, "alignment-workspaces"))).toEqual([]);
  expect(await readdir(join(stateRoot, "native"))).toEqual([]);
});

it.each([
  ["ENOENT", "blocked_input", "retryable"],
  ["ENOSPC", "resource_limit", "retryable"],
  ["legacy", "internal_error", "blocked"],
])(
  "retries a restored recording after a %s staging failure",
  async (code, classification, state) => {
    const { first, media, options } = await recordingFixture();
    const launched = fakeClient("remote_failure");
    vi.spyOn(media, "stageAnalysisInput").mockRejectedValueOnce(
      Object.assign(Error("staging"), { code }),
    );
    expect(await recognizeChords(options, first, media)).toBe(false);
    const file = join(stateRoot, "song-analysis", first, "analysis-jobs/state.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      jobs: [{ state }],
      attempts: [{ failure: { classification } }],
    });
    expect(launched).not.toHaveBeenCalled();
    await recognizeChords(options, first, media);
    expect(launched).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(file, "utf8")).attempts).toHaveLength(2);
  },
);

it("blocks the runtime across songs until the next application session", async () => {
  const { first, media, options, create } = await recordingFixture();
  const launched = fakeClient("protocol_violation");
  expect(await recognizeChords(options, first, media)).toBe(false);
  const second = await create(1);
  expect(await recognizeChords(options, second, media)).toBe(false);
  expect(launched).toHaveBeenCalledOnce();
  const library = await openProjectLibrary({ stateRoot });
  const nextMedia = new LocalMediaService({ library, pickFile: async () => null });
  await recognizeChords({ ...options, library }, second, nextMedia);
  expect(launched).toHaveBeenCalledTimes(2);
});

it("retains the recovery journal and blocks the shared CPU slot after unconfirmed termination", async () => {
  const { first, media, options } = await recordingFixture();
  const launched = fakeClient("cleanup_failure");
  expect(await recognizeChords(options, first, media)).toBe(false);
  expect(launched).toHaveBeenCalledOnce();
  const files = await readdir(join(stateRoot, "alignment-workspaces"));
  expect(files).toHaveLength(1);
  expect(await readdir(join(stateRoot, "native"))).toEqual(files);
  const file = join(stateRoot, "song-analysis", first, "analysis-jobs/state.json");
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    circuitBreaker: { classification: "containment_violation" },
    jobs: [{ state: "blocked" }],
  });
  await expect(withCpuWork(new AbortController().signal, async () => true)).rejects.toBeInstanceOf(
    CpuWorkCleanupFailure,
  );
});
