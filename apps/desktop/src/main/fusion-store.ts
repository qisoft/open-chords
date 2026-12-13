import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  createReadStream,
  createWriteStream,
  lstatSync,
  renameSync,
  mkdirSync,
  openSync,
  closeSync,
  fstatSync,
  ftruncateSync,
  unlinkSync,
} from "node:fs";
import { copyFile, mkdir, lstat, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import type { FusionAction, FusionStatus } from "@open-chords/contracts";
import { z } from "zod";

import { readBoundedFile } from "./bounded-file.ts";
import { assets } from "./fusion-assets.ts";
import type { NetworkMode } from "./network-mode.ts";

type Build = {
  sha: string;
  worker: string;
  platform: string;
  arch: string;
  bytes: number;
  archive?: string;
};
declare const OPEN_CHORDS_FUSION_BUILD: Build | null;
type Asset = (typeof assets)[number];
const size = async (path: string) => {
  const stat = await lstat(path).catch(() => null);
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("Invalid Fusion file");
  return stat?.size ?? 0;
};
async function ensureStoreRoot(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  });
  if (!directoryIdentity(path)) throw Error("Missing Fusion directory");
}

function directoryIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory()) throw Error("Invalid Fusion directory");
  return `${stat.dev}:${stat.ino}`;
}

// Snapshot every manifest directory (including missing ones) before yielding.
// Keep paths relative so the same guard follows active when rotated to previous.
function guardTree(base: string, files: Asset[], create = false) {
  const parents = new Set([""]);
  for (const file of files) {
    let parent = "";
    for (const component of file.name.split("/").slice(0, -1)) {
      parent = join(parent, component);
      parents.add(parent);
    }
  }
  const directories = Array.from(parents, (parent) => {
    const path = join(base, parent);
    if (create && !directoryIdentity(path)) mkdirSync(path, { mode: 0o700 });
    return { parent, identity: directoryIdentity(path) };
  });
  return {
    present: directories[0]!.identity !== undefined,
    check(target = base) {
      for (const { parent, identity } of directories)
        if (directoryIdentity(join(target, parent)) !== identity)
          throw Error("Fusion directory changed during installation");
    },
  };
}

// Detach the checked tree before yielding to asynchronous recursive cleanup.
// Never re-resolve a reusable slot such as 'previous' in a pending removal.
async function retire(
  root: ReturnType<typeof guardTree>,
  tree: ReturnType<typeof guardTree>,
  path: string,
) {
  root.check();
  tree.check(path);
  if (!tree.present) return;
  const retired = join(dirname(path), ".retired-" + randomUUID());
  renameSync(path, retired);
  root.check();
  tree.check(retired);
  await rm(retired, { recursive: true, force: true });
}

function stagedFile(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw Error("Invalid Fusion file");
  return stat;
}

function checkFile(path: string, original: ReturnType<typeof stagedFile>) {
  const current = stagedFile(path);
  if (
    current?.dev !== original?.dev ||
    current?.ino !== original?.ino ||
    current?.size !== original?.size ||
    current?.mtimeNs !== original?.mtimeNs
  )
    throw Error("Fusion asset changed during installation");
}

const exists = async (path: string) => !!(await lstat(path).catch(() => null));
async function hash(path: string, signal?: AbortSignal) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) h.update(chunk);
  return h.digest("hex");
}
/** Inspect the actual private Windows copy or the signed XPC resources, including
 * extra importable modules. Only enumerate paths obtained from the filesystem. */
export async function verifyFusionRuntime(root: string, build: Build, signal: AbortSignal) {
  const manifest = await readBoundedFile(join(root, "runtime-info.json"), 12 * 1024 * 1024);
  if (createHash("sha256").update(manifest).digest("hex") !== build.sha)
    throw Error("Invalid Fusion manifest");
  const expected = new Map(
    Object.entries(
      z
        .record(z.string(), z.string().regex(/^[0-9a-f]{64}$/))
        .parse(JSON.parse(manifest.toString("utf8"))),
    ),
  );
  if (
    expected.get("align.py") !== build.worker ||
    !expected.has("entry.py") ||
    !expected.has("session.py") ||
    !expected.has(build.platform === "win32" ? "py/python.exe" : "py/bin/python3.12")
  )
    throw Error("Incomplete Fusion manifest");
  let remaining = 100000;
  async function visit(directory: string, prefix: string, depth: number) {
    signal.throwIfAborted();
    if (depth > 64 || !(await lstat(directory)).isDirectory())
      throw Error("Invalid Fusion runtime directory");
    const names = await readdir(directory, { withFileTypes: true });
    remaining -= names.length;
    if (remaining < 0) throw Error("Oversized Fusion runtime");
    for (const entry of names) {
      signal.throwIfAborted();
      const name = prefix + entry.name;
      if (name === "runtime-info.json") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path, name + "/", depth + 1);
      else {
        if (
          !entry.isFile() ||
          !expected.has(name) ||
          (await hash(path, signal)) !== expected.get(name)
        )
          throw Error("Invalid Fusion runtime file");
        expected.delete(name);
      }
    }
  }
  await visit(root, "", 0);
  if (expected.size) throw Error("Missing Fusion runtime file");
}

async function download(
  asset: Asset,
  path: string,
  signal: AbortSignal,
  progress: (n: number) => void,
  beforeWrite: () => void,
) {
  const original = stagedFile(path);
  let offset = Number(original?.size ?? 0n);
  let url = new URL(asset.url);
  for (let redirects = 0; redirects < 8; redirects++) {
    const response = await fetch(url, {
      redirect: "manual",
      headers: {
        "Accept-Encoding": "identity",
        ...(offset ? { Range: "bytes=" + offset + "-" } : {}),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3600000)]),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const next = new URL(response.headers.get("location") ?? "", url);
      if (
        next.protocol !== "https:" ||
        next.username ||
        next.password ||
        !(
          next.origin === new URL(asset.url).origin ||
          next.hostname.endsWith(".hf.co") ||
          next.hostname.endsWith(".huggingface.co")
        )
      )
        throw Error("redirect");
      url = next;
      continue;
    }
    if (response.status === 200) offset = 0;
    else if (
      response.status !== 206 ||
      response.headers.get("content-range") !==
        "bytes " + offset + "-" + (asset.bytes - 1) + "/" + asset.bytes
    ) {
      await response.body?.cancel();
      throw Error("range");
    }
    if (!response.body) throw Error("body");
    let fd: number | undefined;
    let target: ReturnType<typeof stagedFile>;
    try {
      beforeWrite();
      checkFile(path, original);
      // Open without truncation. An existing partial file must still be the
      // exact file whose range was requested, even if the server returned 200.
      fd = openSync(
        path,
        original ? constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) : "wx",
        0o600,
      );
      const current = fstatSync(fd, { bigint: true });
      target = current;
      if (
        !current.isFile() ||
        current.nlink !== 1n ||
        (original &&
          (current.dev !== original.dev ||
            current.ino !== original.ino ||
            current.size !== original.size))
      )
        throw Error("Fusion download target changed");
      beforeWrite();
      if (!offset) ftruncateSync(fd);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      await response.body.cancel();
      throw error;
    }
    await pipeline(
      response.body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          offset += chunk.length;
          if (offset > asset.bytes) throw Error("overflow");
          progress(offset);
          yield chunk;
        }
      },
      createWriteStream(path, { fd, start: offset }),
      { signal },
    );
    beforeWrite();
    const completed = stagedFile(path);
    if (completed?.dev !== target.dev || completed.ino !== target.ino || offset !== asset.bytes)
      throw Error("incomplete");
    return;
  }
  throw Error("redirects");
}
export class FusionStore {
  readonly root: string;
  readonly active: string;
  readonly stage: string;
  readonly previous: string;
  readonly info: FusionStatus;
  readonly revision: string;
  private controller?: AbortController;
  private task = Promise.resolve();
  private stop: () => void;
  private users = 0;
  readonly network: NetworkMode;
  readonly resources: string;
  readonly build: Build;
  readonly files: Asset[];
  private constructor(
    stateRoot: string,
    network: NetworkMode,
    resources: string,
    build: Build,
    files: Asset[],
  ) {
    this.network = network;
    this.resources = resources;
    this.build = build;
    this.files = files;
    this.root = join(stateRoot, "fusion-pack");
    this.active = join(this.root, "active");
    this.stage = join(this.root, "staging");
    this.previous = join(this.root, "previous");
    this.revision = createHash("sha256")
      .update(JSON.stringify([build.sha, build.worker, files]))
      .digest("hex");
    const total = files.reduce((sum, f) => sum + f.bytes, 0);
    this.info = {
      state: "missing",
      installed: false,
      dismissed: false,
      received: 0,
      total,
      disk: total + build.bytes,
    };
    this.stop = network.subscribe(() => {
      if (network.offline) this.controller?.abort();
    });
  }
  static async open(
    stateRoot: string,
    network: NetworkMode,
    resources: string,
    build = typeof OPEN_CHORDS_FUSION_BUILD === "undefined" ? null : OPEN_CHORDS_FUSION_BUILD,
    files = assets,
  ) {
    if (!build || build.platform !== process.platform || build.arch !== process.arch)
      return undefined;
    const store = new FusionStore(stateRoot, network, resources, build, files);
    try {
      await ensureStoreRoot(store.root);
      const { root, active, previous } = store.snapshot();
      if (!active.present && previous.present) renameSync(store.previous, store.active);
      else if (previous.present) await retire(root, previous, store.previous);
      store.info.dismissed = !!(await size(join(store.root, "dismissed")));
      await store.inspect();
      if (await exists(store.stage)) {
        store.info.state = "paused";
        store.info.received = 0;
        for (const file of files)
          store.info.received += Math.min(file.bytes, await size(join(store.stage, file.name)));
      }
      return store;
    } catch {
      store.stop();
      return undefined;
    }
  }
  private snapshot(install = false) {
    const root = guardTree(this.root, []);
    if (!root.present) throw Error("Missing Fusion store");
    const active = guardTree(this.active, this.files);
    const previous = guardTree(this.previous, this.files);
    const stage = guardTree(this.stage, this.files, install);
    return { root, active, previous, stage };
  }
  private async dismiss() {
    await ensureStoreRoot(this.root);
    const path = join(this.root, "dismissed");
    if (!(await size(path))) {
      await rm(path, { force: true });
      await writeFile(path, "1", { flag: "wx", mode: 0o600 });
    }
    this.info.dismissed = true;
  }
  private async inspect() {
    const info = this.info;
    info.installed = await exists(this.active);
    info.state = info.installed ? "update" : "missing";
    info.received = 0;
    if (
      (await readBoundedFile(join(this.active, "installed"), 64).catch(() => null))?.toString() !==
      this.revision
    )
      return;
    // This is a startup hint only. The exact staged inputs are rehashed for every launch.
    for (const f of this.files)
      if ((await size(join(this.active, f.name)).catch(() => 0)) !== f.bytes) return;
    info.state = "ready";
    info.received = info.total;
  }
  get embeddedRuntime() {
    return join(
      this.resources,
      "../../XPCServices/OpenChordsAnalysisService.xpc/Contents/Resources/open-chords-fusion",
    );
  }
  private async verifyPackage(signal: AbortSignal) {
    if (this.build.archive) {
      if ((await hash(join(this.resources, "engine.tgz"), signal)) !== this.build.archive)
        throw Error("Invalid Fusion archive");
    } else await verifyFusionRuntime(this.embeddedRuntime, this.build, signal);
  }
  private async stageInputs(runtime: string, workspace: string, signal: AbortSignal) {
    const { root, active } = this.snapshot();
    try {
      if (this.build.archive) {
        await this.verifyPackage(signal);
        const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
        await promisify(execFile)(
          tar,
          ["-xzf", join(this.resources, "engine.tgz"), "-C", runtime],
          { windowsHide: true, signal },
        );
      }
      for (const file of this.files) {
        signal.throwIfAborted();
        const source = join(this.active, file.name);
        const path = join(workspace, "models", file.name);
        if ((await size(source)) !== file.bytes) throw Error("Invalid Fusion model");
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await copyFile(source, path, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        if ((await hash(path, signal)) !== file.sha) throw Error("Invalid Fusion model");
      }
      await verifyFusionRuntime(runtime, this.build, signal);
    } catch (error) {
      if (!signal.aborted) {
        this.info.state = "update";
        root.check();
        active.check();
        await rm(join(this.active, "installed"), { force: true });
        this.info.error =
          "Unable to verify the karaoke engine or models. Check free space and repair the installation.";
      }
      throw error;
    }
  }
  acquire() {
    if (this.info.state !== "ready") return undefined;
    this.users++;
    return {
      stageInputs: (runtime: string, workspace: string, signal: AbortSignal) =>
        this.stageInputs(runtime, workspace, signal),
      release: () => {
        this.users--;
      },
    };
  }
  async action(action: FusionAction) {
    const info = this.info;
    if (action === "dismiss") await this.dismiss();
    if (action === "pause" || action === "cancel") this.controller?.abort();
    if (action === "cancel") await this.task;
    if (!this.controller && ["install", "remove", "cancel"].includes(action)) {
      if (this.users) return { ...info, error: "Wait for the current song to finish syncing." };
      if (action === "install" && this.network.offline)
        return { ...info, error: "Turn off Offline mode to download models." };
      const controller = new AbortController();
      this.controller = controller;
      delete info.error;
      info.state = action === "install" ? "downloading" : "removing";
      this.task = (async () => {
        if (action === "install") await this.install(controller.signal);
        else {
          const { root, stage, active } = this.snapshot();
          await retire(root, stage, this.stage);
          if (action === "remove") {
            await retire(root, active, this.active);
            await this.dismiss();
          }
        }
        await this.inspect();
      })()
        .catch((e: unknown) => {
          info.state = controller.signal.aborted ? "paused" : "failed";
          if (!controller.signal.aborted)
            info.error =
              e instanceof Error && "code" in e && e.code === "ENOSPC"
                ? "Free up disk space and retry."
                : "Installation incomplete. Check your connection and free space, then retry.";
        })
        .finally(() => {
          delete this.controller;
        });
    }
    return { ...info };
  }
  idle() {
    return this.task;
  }
  close() {
    this.stop();
    this.controller?.abort();
    return this.task;
  }
  private async install(signal: AbortSignal) {
    const { root, stage, active, previous } = this.snapshot(true);
    const checkInstallation = () => {
      root.check();
      stage.check();
      active.check();
      previous.check();
      signal.throwIfAborted();
    };
    const markerPath = join(this.stage, "installed");
    const oldMarker = stagedFile(markerPath);
    const verified = new Map<string, ReturnType<typeof stagedFile>>();
    let completed = 0;
    for (const file of this.files) {
      signal.throwIfAborted();
      const path = join(this.stage, file.name);
      checkInstallation();
      const initial = stagedFile(path);
      if (
        initial &&
        (initial.size === 0n ||
          (Number(initial.size) >= file.bytes && (await hash(path, signal)) !== file.sha))
      ) {
        checkInstallation();
        checkFile(path, initial);
        unlinkSync(path);
      }
      if (!stagedFile(path)) {
        for (const base of [this.active, join(homedir(), ".local/share/open-chords/karaoke-v1")]) {
          const source = join(base, file.name);
          if (
            (await size(source).catch(() => 0)) === file.bytes &&
            (await hash(source, signal)) === file.sha
          ) {
            checkInstallation();
            await copyFile(source, path, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
            break;
          }
        }
      }
      checkInstallation();
      if (Number(stagedFile(path)?.size ?? 0n) < file.bytes)
        await download(
          file,
          path,
          signal,
          (n) => {
            this.info.received = completed + n;
          },
          checkInstallation,
        );
      checkInstallation();
      const candidate = stagedFile(path);
      const digest = await hash(path, signal);
      checkInstallation();
      checkFile(path, candidate);
      if (!candidate || digest !== file.sha) {
        if (candidate) unlinkSync(path);
        throw Error("model integrity");
      }
      verified.set(path, candidate);
      completed += file.bytes;
      this.info.received = completed;
    }
    this.info.state = "preparing";
    await this.verifyPackage(signal);
    // The launcher copies only manifest assets. Leave any legacy runtime
    // files inert rather than recursively deleting descendants of staging.
    // Replace a stale marker atomically without following its destination.
    const marker = join(this.stage, ".installed-" + randomUUID());
    checkInstallation();
    await writeFile(marker, this.revision, { flag: "wx", mode: 0o600 });
    checkInstallation();
    checkFile(markerPath, oldMarker);
    renameSync(marker, markerPath);
    checkInstallation();
    if (previous.present) await retire(root, previous, this.previous);
    root.check();
    stage.check();
    active.check();
    signal.throwIfAborted();
    for (const [path, file] of verified) checkFile(path, file);
    if (directoryIdentity(this.previous)) throw Error("Occupied Fusion backup");
    if (active.present) renameSync(this.active, this.previous);
    try {
      root.check();
      stage.check();
      active.check(this.previous);
      if (directoryIdentity(this.active)) throw Error("Occupied Fusion destination");
      renameSync(this.stage, this.active);
    } catch (error) {
      root.check();
      active.check(this.previous);
      if (active.present && !directoryIdentity(this.active)) renameSync(this.previous, this.active);
      throw error;
    }
    await retire(root, active, this.previous);
  }
}
