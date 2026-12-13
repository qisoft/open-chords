import { createHash } from "node:crypto";
import { mkdir, mkdtemp, symlink, readFile, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { FusionStore } from "../apps/desktop/src/main/fusion-store.ts";
import { openNetworkMode } from "../apps/desktop/src/main/network-mode.ts";
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture(asset = "sample") {
  const root = await mkdtemp(join(tmpdir(), "test fusion "));
  roots.push(root);
  const network = await openNetworkMode(root);
  const resources = join(root, "Resources/fusion");
  const runtime = join(
    root,
    "XPCServices/OpenChordsAnalysisService.xpc/Contents/Resources/open-chords-fusion",
  );
  const interpreter = process.platform === "win32" ? "py/python.exe" : "py/bin/python3.12";
  await mkdir(join(runtime, "py/bin"), { recursive: true });
  await mkdir(join(runtime, "deps"));
  const manifest: Record<string, string> = {};
  for (const file of [interpreter, "align.py", "entry.py", "session.py", "deps/module.py"]) {
    await writeFile(join(runtime, file), "worker");
    manifest[file] = digest("worker");
  }
  await writeFile(join(runtime, "runtime-info.json"), JSON.stringify(manifest));
  const build = {
    platform: process.platform,
    arch: process.arch,
    sha: digest(JSON.stringify(manifest)),
    worker: digest("worker"),
    bytes: 30,
  };
  const files = [
    { name: asset, bytes: 6, sha: digest("abcdef"), url: "https://example.org/sample" },
  ];
  const open = async () => (await FusionStore.open(root, network, resources, build, files))!;
  return { store: await open(), open, network, build, runtime, interpreter, root };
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

it.each(["interpreter", "align.py", "deps/module.py", "deps/extra.py", "model"])(
  "blocks an altered %s before launch and asks for repair",
  async (kind) => {
    const { store, runtime, interpreter, root, open } = await fixture();
    vi.stubGlobal("fetch", async () => new Response("abcdef"));
    await store.action("install");
    await store.idle();
    const lease = store.acquire()!;
    const signal = new AbortController().signal;
    await lease.stageInputs(runtime, join(root, "job1"), signal);
    expect(await readFile(join(root, "job1/models/sample"), "utf8")).toBe("abcdef");
    await writeFile(
      kind === "model"
        ? join(store.active, "sample")
        : join(runtime, kind === "interpreter" ? interpreter : kind),
      "tamper",
    );
    await expect(lease.stageInputs(runtime, join(root, "job2"), signal)).rejects.toThrow("Fusion");
    lease.release();
    expect(store.info.state).toBe("update");
    expect(store.acquire()).toBeUndefined();
    expect((await open()).info.state).toBe("update");
  },
);

it("imports only verified model data from a script installation", async () => {
  const { root, store, runtime } = await fixture();
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", root);
  const legacy = join(root, ".local/share/open-chords/karaoke-v1");
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "sample"), "abcdef");
  await writeFile(join(legacy, "align.py"), "legacy");
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
  await store.action("install");
  await store.idle();
  expect(request).not.toHaveBeenCalled();
  expect(store.info.state).toBe("ready");
  await expect(readFile(join(store.active, "align.py"))).rejects.toMatchObject({ code: "ENOENT" });
  const lease = store.acquire()!;
  await lease.stageInputs(runtime, join(root, "job"), new AbortController().signal);
  lease.release();
  expect(await readFile(join(root, "job/models/sample"), "utf8")).toBe("abcdef");
});

it.each(["root", "stage", "asset parent"])(
  "refuses a redirected Fusion %s before migration",
  async (kind) => {
    const { root, store, open } = await fixture(
      kind === "asset parent" ? "folder/sample" : "sample",
    );
    const outside = join(root, "unrelated");
    await mkdir(join(outside, "py"), { recursive: true });
    await writeFile(join(outside, "py", "private"), "untouched");
    await writeFile(join(outside, "installed"), "external");
    await writeFile(join(outside, "sample"), "abcdef");
    if (kind === "root") await rename(store.root, join(root, "original"));
    if (kind === "asset parent") await mkdir(store.stage);
    const target =
      kind === "root" ? store.root : kind === "stage" ? store.stage : join(store.stage, "folder");
    await symlink(outside, target, process.platform === "win32" ? "junction" : "dir");
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    await store.action("install");
    await store.idle();
    expect(store.info.state).toBe("failed");
    expect(request).not.toHaveBeenCalled();
    await store.close();
    expect(await open()).toBeUndefined();
    expect(await readFile(join(outside, "py", "private"), "utf8")).toBe("untouched");
    expect(await readFile(join(outside, "installed"), "utf8")).toBe("external");
    expect(await readFile(join(outside, "sample"), "utf8")).toBe("abcdef");
  },
);

it("checks asset parents again after waiting for a download", async () => {
  const { root, store } = await fixture("folder/sample");
  const outside = join(root, "other");
  await mkdir(outside);
  await writeFile(join(outside, "sample"), "private");
  vi.stubGlobal("fetch", async () => {
    const folder = join(store.stage, "folder");
    await rename(folder, join(root, "saved"));
    await symlink(outside, folder, process.platform === "win32" ? "junction" : "dir");
    return new Response("abcdef");
  });
  await store.action("install");
  await store.idle();
  expect(store.info.state).toBe("failed");
  expect(await readFile(join(outside, "sample"), "utf8")).toBe("private");
});
