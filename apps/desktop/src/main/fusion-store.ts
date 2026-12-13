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
  writeFileSync,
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
  const names = files.map((file) => file.name);
  if (files.length) names.push("installed");
  const leaves = new Map(names.map((name) => [name, stagedFile(join(base, name))]));
  return {
    leaves,
    present: directories[0]!.identity !== undefined,
    check(target = base) {
      for (const { parent, identity } of directories)
        if (directoryIdentity(join(target, parent)) !== identity)
          throw Error("Fusion directory changed during installation");
      for (const [name, original] of leaves) checkFile(join(target, name), original);
    },
  };
}

type Tree = ReturnType<typeof guardTree>;

// Bind the cleanup name to both directory identities. A replacement tree or
// a copied cleanup name in another store must never be treated as our trash.
function retirementKey(root: string, path: string, nonce: string) {
  return createHash("sha256")
    .update(JSON.stringify([directoryIdentity(root), directoryIdentity(path), nonce]))
    .digest("hex");
}

async function recoverRetirements(base: string, root: Tree) {
  for (const name of await readdir(base)) {
    const match = /^\.retired-([a-f0-9-]{36})-([a-f0-9]{64})$/.exec(name);
    if (!match) continue;
    const path = join(base, name);
    root.check();
    if (retirementKey(base, path, match[1]!) !== match[2]) throw Error("Changed Fusion retirement");
    await rm(path, { recursive: true, force: true });
  }
}

// Detach the checked tree before yielding to asynchronous recursive cleanup.
// Never re-resolve a reusable slot such as 'previous' in a pending removal.
async function retire(root: Tree, tree: Tree, path: string) {
  root.check();
  tree.check(path);
  if (!tree.present) return;
  const nonce = randomUUID();
  const retired = join(
    dirname(path),
    ".retired-" + nonce + "-" + retirementKey(dirname(path), path, nonce),
  );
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

function recordWrite(
  stage: Tree,
  name: string,
  path: string,
  target: NonNullable<ReturnType<typeof stagedFile>>,
) {
  const completed = stagedFile(path);
  if (completed?.dev === target.dev && completed.ino === target.ino)
    stage.leaves.set(name, completed);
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
  stage: Tree,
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
      stage.leaves.set(asset.name, current);
      beforeWrite();
      if (!offset) ftruncateSync(fd);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      await response.body.cancel();
      throw error;
    }
    try {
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
    } finally {
      recordWrite(stage, asset.name, path, target);
    }
    beforeWrite();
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
  private installation?: { root: Tree; stage: Tree; active: Tree; previous: Tree };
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
      await recoverRetirements(store.root, root);
      root.check();
      active.check();
      previous.check();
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
    let original: { root: Tree; active: Tree } | undefined;
    try {
      original = this.snapshot();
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
        this.info.error =
          "Unable to verify the karaoke engine or models. Check free space and repair the installation.";
        if (original) {
          original.root.check();
          original.active.check();
          if (original.active.leaves.get("installed")) unlinkSync(join(this.active, "installed"));
        }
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
    const cancelling = action === "cancel" ? this.installation : undefined;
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
          const { root, stage, active } = cancelling ?? this.snapshot();
          if (action === "remove") await recoverRetirements(this.root, root);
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
          delete this.installation;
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
    this.installation = this.snapshot(true);
    const { root, stage, active, previous } = this.installation;
    const checkInstallation = () => {
      root.check();
      stage.check();
      active.check();
      previous.check();
      signal.throwIfAborted();
    };
    const markerPath = join(this.stage, "installed");

    let completed = 0;
    for (const file of this.files) {
      signal.throwIfAborted();
      const path = join(this.stage, file.name);
      checkInstallation();
      const initial = stage.leaves.get(file.name);
      if (
        initial &&
        (initial.size === 0n ||
          (Number(initial.size) >= file.bytes && (await hash(path, signal)) !== file.sha))
      ) {
        checkInstallation();
        unlinkSync(path);
        stage.leaves.set(file.name, undefined);
      }
      if (!stagedFile(path)) {
        for (const base of [this.active, join(homedir(), ".local/share/open-chords/karaoke-v1")]) {
          const source = join(base, file.name);
          if (
            (await size(source).catch(() => 0)) === file.bytes &&
            (await hash(source, signal)) === file.sha
          ) {
            checkInstallation();
            // Keep an interrupted copy as a resumable partial asset. Only the
            // file opened by this installation may update the snapshot.
            const fd = openSync(path, "wx", 0o600);
            const target = fstatSync(fd, { bigint: true });
            try {
              await pipeline(createReadStream(source), createWriteStream(path, { fd }), { signal });
            } finally {
              recordWrite(stage, file.name, path, target);
            }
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
          stage,
        );
      checkInstallation();
      const candidate = stagedFile(path);
      const digest = await hash(path, signal);
      checkInstallation();
      if (!candidate || digest !== file.sha) {
        if (candidate) unlinkSync(path);
        stage.leaves.set(file.name, undefined);
        throw Error("model integrity");
      }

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
    writeFileSync(marker, this.revision, { flag: "wx", mode: 0o600 });
    const written = stagedFile(marker);
    if (!written || (await readBoundedFile(marker, 64)).toString() !== this.revision)
      throw Error("Invalid temporary Fusion marker");
    checkInstallation();
    checkFile(marker, written);
    renameSync(marker, markerPath);
    stage.leaves.set("installed", written);
    checkInstallation();
    if (previous.present) await retire(root, previous, this.previous);
    if ((await readBoundedFile(markerPath, 64)).toString() !== this.revision)
      throw Error("Invalid Fusion marker");
    root.check();
    stage.check();
    active.check();
    signal.throwIfAborted();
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
    stage.check(this.active);
    await retire(root, active, this.previous);
  }
}
