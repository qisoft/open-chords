import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream, lstatSync, renameSync } from "node:fs";
import { copyFile, mkdir, lstat, readdir, rename, rm, writeFile } from "node:fs/promises";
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
// Check one component at a time: recursive mkdir follows existing symlinks
// and Windows junctions before the leaf can be inspected.
async function checkDirectory(path: string, create = false): Promise<boolean> {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    });
  const stat = await lstat(path).catch((error: unknown) => {
    if (!create && error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  });
  if (!stat) return false;
  if (!stat.isDirectory()) throw Error("Invalid Fusion directory");
  return true;
}

// Reject a replacement directory even when it is a real directory. Call the
// guard immediately before a mutation, without yielding between checks.
function directoryGuard(path: string) {
  const original = lstatSync(path, { bigint: true });
  if (!original.isDirectory()) throw Error("Invalid Fusion directory");
  return () => {
    const current = lstatSync(path, { bigint: true });
    if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino)
      throw Error("Fusion directory changed during installation");
  };
}

async function assetParents(base: string, name: string, create = false) {
  let parent = base;
  for (const component of name.split("/").slice(0, -1)) {
    parent = join(parent, component);
    if (!(await checkDirectory(parent, create))) break;
  }
}

const exists = async (path: string) => !!(await lstat(path).catch(() => null));
const clear = (path: string) => rm(path, { recursive: true, force: true });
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
  beforeWrite: () => Promise<void>,
) {
  let offset = await size(path);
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
    try {
      await beforeWrite();
      await size(path);
    } catch (error) {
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
      createWriteStream(path, { flags: offset ? "a" : "w", mode: 0o600 }),
      { signal },
    );
    if (offset !== asset.bytes) throw Error("incomplete");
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
      await store.checkDirectories();
      if (!(await exists(store.active)) && (await exists(store.previous)))
        await rename(store.previous, store.active);
      if (await exists(store.previous)) await clear(store.previous);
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
  private async checkDirectories() {
    await checkDirectory(this.root, true);
    for (const base of [this.active, this.previous, this.stage]) {
      if (!(await checkDirectory(base))) continue;
      for (const file of this.files) await assetParents(base, file.name);
    }
  }
  private async stageParent(file: Asset) {
    if (!(await checkDirectory(this.root)) || !(await checkDirectory(this.stage)))
      throw Error("Missing Fusion staging directory");
    await assetParents(this.stage, file.name, true);
  }
  private async dismiss() {
    await checkDirectory(this.root, true);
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
    try {
      await this.checkDirectories();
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
        await this.checkDirectories();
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
        await this.checkDirectories();
        if (action === "install") await this.install(controller.signal);
        else {
          await clear(this.stage);
          if (action === "remove") {
            await clear(this.active);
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
    const checkRoot = directoryGuard(this.root);
    await checkDirectory(this.stage, true);
    checkRoot();
    const checkStage = directoryGuard(this.stage);
    const checkInstallation = () => {
      checkRoot();
      checkStage();
      signal.throwIfAborted();
    };
    let completed = 0;
    for (const file of this.files) {
      signal.throwIfAborted();
      const path = join(this.stage, file.name);
      await this.stageParent(file);
      checkInstallation();
      if ((await size(path)) >= file.bytes && (await hash(path, signal)) !== file.sha) {
        await this.stageParent(file);
        checkInstallation();
        await rm(path, { force: true });
      }
      if (!(await size(path))) {
        for (const base of [this.active, join(homedir(), ".local/share/open-chords/karaoke-v1")]) {
          const source = join(base, file.name);
          if (
            (await size(source).catch(() => 0)) === file.bytes &&
            (await hash(source, signal)) === file.sha
          ) {
            await this.stageParent(file);
            await size(path);
            checkInstallation();
            await copyFile(source, path, constants.COPYFILE_FICLONE);
            break;
          }
        }
      }
      if ((await size(path)) < file.bytes)
        await download(
          file,
          path,
          signal,
          (n) => {
            this.info.received = completed + n;
          },
          async () => {
            await this.stageParent(file);
            checkInstallation();
          },
        );
      if ((await hash(path, signal)) !== file.sha) {
        await this.stageParent(file);
        checkInstallation();
        await rm(path, { force: true });
        throw Error("model integrity");
      }
      completed += file.bytes;
      this.info.received = completed;
    }
    this.info.state = "preparing";
    await this.verifyPackage(signal);
    await this.checkDirectories();
    // The launcher copies only manifest assets. Leave any legacy runtime
    // files inert rather than recursively deleting descendants of staging.
    // Replace a stale marker atomically without following its destination.
    const marker = join(this.stage, ".installed-" + randomUUID());
    checkInstallation();
    await writeFile(marker, this.revision, { flag: "wx", mode: 0o600 });
    checkInstallation();
    renameSync(marker, join(this.stage, "installed"));
    checkInstallation();
    await clear(this.previous);
    const hadActive = await checkDirectory(this.active);
    checkInstallation();
    if (hadActive) renameSync(this.active, this.previous);
    try {
      checkInstallation();
      renameSync(this.stage, this.active);
    } catch (error) {
      checkRoot();
      if (hadActive) renameSync(this.previous, this.active);
      throw error;
    }
    checkRoot();
    await clear(this.previous);
  }
}
