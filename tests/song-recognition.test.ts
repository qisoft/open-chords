import { existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  prepareAlignmentWorkspace,
  recoverAlignmentWorkspaces,
} from "../apps/desktop/src/main/alignment-worker.ts";
import { LocalAnalysisService } from "../apps/desktop/src/main/local-analysis.ts";
import { LocalMediaService } from "../apps/desktop/src/main/local-media.ts";
import { openProjectLibrary } from "../apps/desktop/src/main/project-library.ts";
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
  verifyPackagedSidecarRuntime: () => ({ runtimeRoot: "runtime" }),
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
        cleanup: () => cleanupPackagedWorkspace(platform, helper, id),
      };
    },
  };
});

beforeEach(async () => {
  stateRoot = await mkdtemp(join(tmpdir(), "oc-recognition-"));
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
