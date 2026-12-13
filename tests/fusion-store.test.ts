import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  symlink,
  readFile,
  readdir,
  rm,
  writeFile,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { FusionStore } from "../apps/desktop/src/main/fusion-store.ts";
import { openNetworkMode } from "../apps/desktop/src/main/network-mode.ts";
const afterMarkerWrite = vi.hoisted(() => vi.fn<(path: string) => Promise<void>>());
const removeRetired = vi.hoisted(() => vi.fn<() => void>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async rm(...args: Parameters<typeof fs.rm>) {
      if (typeof args[0] === "string" && basename(args[0]).startsWith(".retired-")) removeRetired();
      await fs.rm(...args);
    },
  };
});
vi.mock("../apps/desktop/src/main/bounded-file.ts", async (importOriginal) => {
  const { readBoundedFile } =
    await importOriginal<typeof import("../apps/desktop/src/main/bounded-file.ts")>();
  return {
    async readBoundedFile(path: string, limit: number) {
      const result = await readBoundedFile(path, limit);
      if (basename(path).startsWith(".installed-")) await afterMarkerWrite(path);
      return result;
    },
  };
});

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
afterEach(async () => {
  afterMarkerWrite.mockReset();
  removeRetired.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture(asset = "sample", secondAsset = false) {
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
  if (secondAsset) files.push({ ...files[0]!, name: "second" });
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

it.each(["link", "parent", "ancestor", "leaf", "partial"])(
  "preserves an unrelated file after a download %s swap",
  async (kind) => {
    const { root, store } = await fixture("folder/inner/sample");
    const folder = join(store.stage, "folder");
    const parent = join(folder, "inner");
    const sample = join(parent, "sample");
    if (kind === "partial") {
      await mkdir(parent, { recursive: true });
      await writeFile(sample, "abc");
    }
    const outside = join(root, "other");
    await mkdir(outside);
    await writeFile(join(outside, "sample"), "private");
    let swapped = false;
    vi.stubGlobal("fetch", async () => {
      if (kind === "ancestor") {
        await rename(folder, join(root, "original"));
        await mkdir(folder);
        // Keep the immediate parent unchanged to exercise the outer guard.
        await rename(join(root, "original", "inner"), parent);
        await rename(join(outside, "sample"), sample);
      } else if (kind === "leaf" || kind === "partial") {
        if (kind === "partial") await rename(sample, join(root, "saved"));
        await rename(join(outside, "sample"), sample);
      } else {
        await rename(parent, join(root, "saved"));
        if (kind === "parent") await rename(outside, parent);
        else await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
      }
      swapped = true;
      return new Response("abcdef");
    });
    await store.action("install");
    await store.idle();
    expect(swapped).toBe(true);
    expect(store.info.state).toBe("failed");
    expect(await readFile(sample, "utf8")).toBe("private");
  },
);

it.each(["active", "previous"] as const)(
  "preserves a replaced or newly created %s during publication",
  async (slot) => {
    for (const existing of [true, false]) {
      const { root, store } = await fixture("folder/sample");
      const target = store[slot];
      const other = slot === "active" ? store.previous : store.active;
      if (existing) await mkdir(target);
      await mkdir(other);
      await writeFile(join(other, "keep"), "original");
      vi.stubGlobal("fetch", async () => new Response("abcdef"));
      let swapped = false;
      afterMarkerWrite.mockImplementationOnce(async () => {
        if (existing) await rename(target, join(root, "saved"));
        await mkdir(target);
        await writeFile(join(target, "protected"), "private");
        swapped = true;
      });
      await store.action("install");
      await store.idle();
      expect(swapped).toBe(true);
      expect(store.info.state).toBe("failed");
      expect(await readFile(join(target, "protected"), "utf8")).toBe("private");
      expect(await readFile(join(other, "keep"), "utf8")).toBe("original");
    }
  },
);

it.each(["active", "previous", "stage"] as const)(
  "preserves a replaced %s asset directory during publication",
  async (slot) => {
    const { root, store } = await fixture("folder/sample");
    const target = join(store[slot], "folder");
    await mkdir(target, { recursive: true });
    vi.stubGlobal("fetch", async () => new Response("abcdef"));
    let swapped = false;
    afterMarkerWrite.mockImplementationOnce(async () => {
      await rename(target, join(root, "saved"));
      await mkdir(target);
      await writeFile(join(target, "protected"), "private");
      swapped = true;
    });
    await store.action("install");
    await store.idle();
    expect(swapped).toBe(true);
    expect(store.info.state).toBe("failed");
    expect(await readFile(join(target, "protected"), "utf8")).toBe("private");
  },
);

it.each(["link", "directory", "root"])(
  "rejects a staging %s swap during Fusion publication",
  async (kind) => {
    const { root, store } = await fixture();
    vi.stubGlobal("fetch", async () => new Response("abcdef"));
    const outside = join(root, "unrelated");
    await mkdir(join(outside, "deps"), { recursive: true });
    await writeFile(join(outside, "deps", "protected"), "private");
    await writeFile(join(outside, "installed"), "original");
    let swapped = false;
    afterMarkerWrite.mockImplementationOnce(async (marker) => {
      if (kind === "root") {
        const moved = join(root, "moved");
        await rename(store.root, moved);
        await mkdir(store.root);
        await rename(join(moved, "staging"), store.stage);
      } else {
        // Preserve the temporary marker so a missing file cannot mask a
        // missing identity check when installation resumes.
        await rename(marker, join(outside, basename(marker)));
        await rename(store.stage, join(root, "initial"));
        if (kind === "directory") await rename(outside, store.stage);
        else await symlink(outside, store.stage, process.platform === "win32" ? "junction" : "dir");
      }
      swapped = true;
    });
    await store.action("install");
    await store.idle();
    expect(swapped).toBe(true);
    expect(afterMarkerWrite).toHaveBeenCalledOnce();
    expect(store.info.state).toBe("failed");
    const protectedRoot = kind === "directory" ? store.stage : outside;
    expect(await readFile(join(protectedRoot, "deps", "protected"), "utf8")).toBe("private");
    expect(await readFile(join(protectedRoot, "installed"), "utf8")).toBe("original");
    await expect(readFile(join(store.active, "installed"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it("leaves legacy staging files inert and publishes only manifest assets to jobs", async () => {
  const { root, store, runtime } = await fixture();
  await mkdir(join(store.stage, "py"), { recursive: true });
  await writeFile(join(store.stage, "py", "private"), "untouched");
  await writeFile(join(store.stage, "sample"), "abcdef");
  await writeFile(join(store.stage, "installed"), "outdated");
  await store.action("install");
  await store.idle();
  expect(store.info.state).toBe("ready");
  expect(await readFile(join(store.active, "py", "private"), "utf8")).toBe("untouched");
  const lease = store.acquire()!;
  const job = join(root, "job");
  await lease.stageInputs(runtime, job, new AbortController().signal);
  lease.release();
  expect(await readFile(join(job, "models", "sample"), "utf8")).toBe("abcdef");
  await expect(readFile(join(job, "models", "py", "private"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each([true, false])(
  "retains a later staged asset replaced during the first request (existing %s)",
  async (existing) => {
    const { store, root } = await fixture("first", true);
    const target = join(store.stage, "second");
    await mkdir(store.stage);
    if (existing) await writeFile(target, "abc");
    vi.stubGlobal("fetch", async () => {
      if (existing) await rename(target, join(root, "saved"));
      await writeFile(target, "private");
      return new Response("abcdef");
    });
    await store.action("install");
    await store.idle();
    expect(store.info.state).toBe("failed");
    expect(await readFile(target, "utf8")).toBe("private");
  },
);

it.each(["active", "previous"] as const)("refuses to retire a replaced %s file", async (slot) => {
  const { store, root } = await fixture();
  await mkdir(store[slot]);
  const target = join(store[slot], "sample");
  await writeFile(target, "abcdef");
  vi.stubGlobal("fetch", async () => new Response("abcdef"));
  afterMarkerWrite.mockImplementationOnce(async () => {
    await rename(target, join(root, "original"));
    await writeFile(target, "secret");
  });
  await store.action("install");
  await store.idle();
  expect(store.info.state).toBe("failed");
  expect(await readFile(target, "utf8")).toBe("secret");
});

it("keeps the original staging identity while cancellation waits for the download", async () => {
  const { store, root } = await fixture();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  let fail!: (error: Error) => void;
  vi.stubGlobal(
    "fetch",
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
        started();
      }),
  );
  await store.action("install");
  await waiting;
  const cancel = store.action("cancel");
  await rename(store.stage, join(root, "original"));
  await mkdir(store.stage);
  await writeFile(join(store.stage, "unrelated"), "private");
  fail(Error("aborted"));
  await cancel;
  await store.idle();
  expect(store.info.state).toBe("failed");
  expect(await readFile(join(store.stage, "unrelated"), "utf8")).toBe("private");
});

it("keeps the working pack if the temporary marker is replaced", async () => {
  const { store, root } = await fixture();
  vi.stubGlobal("fetch", async () => new Response("abcdef"));
  await store.action("install");
  await store.idle();
  await writeFile(join(store.active, "original"), "working");
  afterMarkerWrite.mockImplementationOnce(async (marker) => {
    await rename(marker, join(root, "saved"));
    await writeFile(marker, "invalid");
  });
  await store.action("install");
  await store.idle();
  expect(store.info.state).toBe("failed");
  expect(await readFile(join(store.active, "original"), "utf8")).toBe("working");
});

it("recovers a failed retirement on restart without deleting unrecognized directories", async () => {
  const { store, open } = await fixture();
  await mkdir(store.stage);
  await mkdir(join(store.root, ".retired-other"));
  removeRetired.mockImplementationOnce(() => {
    throw Error("busy");
  });
  await store.action("remove");
  await store.idle();
  expect(store.info.state).toBe("failed");
  expect((await readdir(store.root)).length).toBe(2);
  await store.close();
  const next = await open();
  expect(await readdir(next.root)).toEqual([".retired-other"]);
  await next.close();
});

it("marks an unsafe directory for repair without invalidating another tree's marker", async () => {
  const { store, root, runtime } = await fixture("folder/sample");
  vi.stubGlobal("fetch", async () => new Response("abcdef"));
  await store.action("install");
  await store.idle();
  const lease = store.acquire()!;
  const folder = join(store.active, "folder");
  const outside = join(root, "other");
  await rename(folder, outside);
  await symlink(outside, folder, process.platform === "win32" ? "junction" : "dir");
  await expect(
    lease.stageInputs(runtime, join(root, "job"), new AbortController().signal),
  ).rejects.toThrow("Fusion");
  lease.release();
  expect(store.info.state).toBe("update");
  expect(store.acquire()).toBeUndefined();
  expect(await readFile(join(store.active, "installed"), "utf8")).toBe(store.revision);
});
