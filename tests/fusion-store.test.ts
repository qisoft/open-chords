import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { FusionStore } from "../apps/desktop/src/main/fusion-store.ts";
import { openNetworkMode } from "../apps/desktop/src/main/network-mode.ts";
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "test fusion "));
  roots.push(root);
  const network = await openNetworkMode(root);
  const archive = join(root, "engine.tgz");
  await mkdir(join(root, "py/bin"), { recursive: true });
  await writeFile(
    join(root, "py", process.platform === "win32" ? "python.exe" : "bin/python3.12"),
    "dummy",
  );
  await writeFile(join(root, "align.py"), "worker");
  execFileSync("tar", ["-czf", archive, "-C", root, "py", "align.py"], { windowsHide: true });
  const build = {
    platform: process.platform,
    arch: process.arch,
    sha: digest(await readFile(archive)),
    worker: digest("worker"),
    bytes: 12,
  };
  const files = [
    { name: "sample", bytes: 6, sha: digest("abcdef"), url: "https://example.org/sample" },
  ];
  const open = async () => (await FusionStore.open(root, network, root, build, files))!;
  return { store: await open(), open, network, build };
}
it("resumes a partial file after restart and switches atomically", async () => {
  const { store, open, build } = await fixture();
  expect(store.info.state).toBe("missing");
  await mkdir(store.stage, { recursive: true });
  await writeFile(join(store.stage, "sample"), "abc");
  await store.close();
  const next = await open();
  expect(next.info).toMatchObject({ state: "paused", received: 3 });
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response("def", { status: 206, headers: { "Content-Range": "bytes 3-5/6" } }),
  );
  vi.stubGlobal("fetch", fetchMock);
  await next.action("install");
  await next.idle();
  expect(fetchMock).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ headers: expect.objectContaining({ Range: "bytes=3-" }) }),
  );
  expect(next.info.state).toBe("ready");
  const lease = next.acquire()!;
  expect((await next.action("remove")).error).toBeDefined();
  lease.release();
  await next.close();
  await rename(next.active, next.previous);
  const restored = await open();
  expect(restored.info.state).toBe("ready");
  await restored.close();
  build.sha = "bad";
  const update = await open();
  expect(update.info.state).toBe("update");
  await update.action("install");
  await update.idle();
  expect(update.info.state).toBe("failed");
  expect(await readFile(join(update.active, "sample"), "utf8")).toBe("abcdef");
  await update.action("remove");
  await update.idle();
  expect((await open()).info).toMatchObject({ state: "missing", dismissed: true });
});
it("rejects corrupted weights, retries and repairs locally", async () => {
  const { store } = await fixture();
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("broken"))
    .mockResolvedValueOnce(new Response("abcdef"));
  vi.stubGlobal("fetch", request);
  for (const state of ["failed", "ready", "ready"]) {
    await store.action("install");
    await store.idle();
    expect(store.info.state).toBe(state);
  }
  expect(request).toHaveBeenCalledTimes(2);
});
it("pauses on offline mode and can discard staged data", async () => {
  const { network, store, open } = await fixture();
  let started!: () => void;
  const fetching = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.stubGlobal(
    "fetch",
    async (_url: URL, { signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(Error("abort")));
        started();
      }),
  );
  await store.action("install");
  await fetching;
  await network.setOffline(true);
  await store.idle();
  expect(store.info.state).toBe("paused");
  expect((await store.action("install")).error).toMatch(/Offline/);
  await store.action("cancel");
  await store.idle();
  await store.action("dismiss");
  expect((await open()).info).toMatchObject({ state: "missing", dismissed: true });
});
