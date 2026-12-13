import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

const helper = vi.hoisted(() => vi.fn<(path: string, args: string[]) => void>());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: helper,
}));
afterEach(() => {
  helper.mockReset();
});

it.each([true, false])(
  "journals Windows preparation failures until cleanup succeeds (%s)",
  async (clean) => {
    vi.resetModules();
    const { prepareAlignmentWorkspace } =
      await import("../apps/desktop/src/main/alignment-worker.ts");
    const { CpuWorkCleanupFailure, withCpuWork } =
      await import("../apps/desktop/src/main/cpu-work.ts");
    const root = await mkdtemp(join(tmpdir(), "alignment-setup-"));
    try {
      helper.mockImplementationOnce(() => {
        throw Error("setup failure");
      });
      if (!clean)
        helper.mockImplementationOnce(() => {
          throw Error("destruction failure");
        });
      const attempt = prepareAlignmentWorkspace(root, "win32", "helper", null);
      await expect(attempt).rejects.toThrow(clean ? "setup_prepare_failed" : CpuWorkCleanupFailure);
      expect(helper).toHaveBeenCalledTimes(2);
      const profile = helper.mock.calls[0]![1][0]!.slice("--prepare=".length);
      expect(helper.mock.calls[1]![1]).toEqual(["--destroy=" + profile]);
      const journal = await readdir(join(root, "alignment-workspaces"));
      expect(journal).toEqual(clean ? [] : [profile.slice("OpenChords.Analysis.".length)]);
      const operation = vi.fn<() => Promise<string>>(async () => "started");
      const next = await withCpuWork(new AbortController().signal, operation).catch(
        (error: unknown) => error,
      );
      expect(next instanceof CpuWorkCleanupFailure).toBe(!clean);
      expect(operation).toHaveBeenCalledTimes(clean ? 1 : 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
