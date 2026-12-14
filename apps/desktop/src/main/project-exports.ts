import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { ExportActionSchema, type ExportAction } from "@open-chords/contracts";
import {
  canonicalSerialize,
  captureJsonExport,
  JsonExportOptionsSchema,
  projectLeadSheet,
  projectLrc,
  serializeChordPro,
  serializeJsonExport,
  StableIdSchema,
  type OpenChordsJsonSnapshot,
} from "@open-chords/domain";
import { z } from "zod";

import { readBoundedFile } from "./bounded-file.ts";
import { syncDirectory } from "./filesystem-durability.ts";
import type { LocalMediaService } from "./local-media.ts";
import { renderLeadSheetPdf } from "./pdf-lead-sheet.ts";
import {
  ARCHIVE_EXTENSION,
  ArchiveTooLargeError,
  archivedProjectFor,
  receiptDisplayName,
  writePortableProjectArchive,
} from "./project-archive-format.ts";
import { ARCHIVE_ZIP_LIMITS } from "./project-archive-zip.ts";
import { ExportReceiptSchema } from "./project-library-records.ts";
import type { ProjectLibrary } from "./project-library.ts";

export type ExportFormat = "open_chords_json" | "chordpro" | "lrc" | "pdf" | "project_archive";
const MiB = 1024 * 1024;
const TARGETS: Record<ExportFormat, { extension: string; label: string; maxBytes: number }> = {
  open_chords_json: { extension: ".json", label: "Open Chords JSON", maxBytes: 32 * MiB },
  chordpro: { extension: ".cho", label: "ChordPro", maxBytes: 8 * MiB },
  lrc: { extension: ".lrc", label: "LRC lyrics", maxBytes: 4 * MiB },
  pdf: { extension: ".pdf", label: "PDF lead sheet", maxBytes: 64 * MiB },
  project_archive: {
    extension: ARCHIVE_EXTENSION,
    label: "Portable Project Archive",
    maxBytes: ARCHIVE_ZIP_LIMITS.maxArchiveBytes,
  },
};
export const exportTarget = (format: ExportFormat) => ({
  label: TARGETS[format].label,
  extension: TARGETS[format].extension.slice(1),
});
const revisionRequest = {
  projectId: StableIdSchema,
  expectedProjectRevisionId: z.string().regex(/^projectrevision_[a-f0-9]{32}$/),
};
const snapshotRequestSchema = JsonExportOptionsSchema.extend(revisionRequest);
const lrcRequestSchema = z.strictObject(revisionRequest);
const archiveRequestSchema = z.strictObject({ ...revisionRequest, includeMedia: z.boolean() });
const EXPORT_JOURNAL_LIMIT = 4 * 1024 * 1024;
const ExportJournalSchema = z.strictObject({
  version: z.literal(1),
  ownerRevision: z
    .string()
    .regex(/^projectrevision_[a-f0-9]{32}$/)
    .optional(),
  libraryRoot: z.string().min(1),
  projectId: StableIdSchema,
  receipt: ExportReceiptSchema,
});

type Options = {
  library: ProjectLibrary;
  media?: Pick<LocalMediaService, "readVerifiedProjectRange">;
  stateRoot: string;
  protectedRoots?: string[];
  pickTarget: (format: ExportFormat) => Promise<string | null>;
};
type Prepared = {
  activeViewHash: string;
  content: Buffer;
  omissions: string[];
  profileVersion: string;
};
type Projection = Omit<Prepared, "activeViewHash">;
type PublicationState = "saved" | "cancelled" | "receipt_pending" | "too_large" | "unavailable";

class ExportTooLargeError extends Error {
  constructor() {
    super("Export exceeds its size budget");
    this.name = "ExportTooLargeError";
  }
}

class ExportMediaUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The verified Project Range is unavailable for this export", { cause });
    this.name = "ExportMediaUnavailableError";
  }
}

const hash = (value: string | Buffer) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const activeViewHash = (snapshot: OpenChordsJsonSnapshot) =>
  hash(
    canonicalSerialize({
      project: snapshot.project,
      provenance: snapshot.provenance,
      userAuthorship: snapshot.userAuthorship,
      selection: snapshot.selection,
      original: snapshot.original,
      effectiveTimeline: snapshot.effectiveTimeline,
      presentation: snapshot.presentation,
      ...(snapshot.lyrics ? { lyrics: snapshot.lyrics } : {}),
    }),
  );
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const nested = (root: string, target: string) => {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
};

export async function openProjectExports(options: Options) {
  const service = new ProjectExports(options);
  await service.recover();
  return service;
}

export class ProjectExports {
  readonly #options: Options;
  readonly #journalRoot: string;
  #controller: AbortController | null = null;
  #pendingRecovery = 0;
  #recovering = false;
  constructor(options: Options) {
    this.#options = options;
    this.#journalRoot = join(options.stateRoot, "export-pending");
  }
  cancel() {
    this.#controller?.abort();
  }
  get busy() {
    return this.#controller !== null || this.#recovering;
  }
  get pendingRecovery() {
    return this.#pendingRecovery;
  }
  receipts(projectId: string) {
    return this.#options.library.listExportReceipts(projectId);
  }

  async withSongDeletion(remove: () => Promise<void>) {
    if (this.busy) throw new Error("Export is running");
    this.#recovering = true;
    try {
      await remove();
      // A failed Trash sync leaves the move visible but not necessarily durable.
      if (this.#pendingRecovery) await this.#recoverPending(true);
    } finally {
      this.#recovering = false;
    }
  }

  async #performAction(action: ExportAction) {
    if (action.type === "list") return "idle";
    if (action.type === "cancel") {
      this.cancel();
      return this.busy ? "cancelling" : "idle";
    }
    if (action.type === "recover") {
      if (this.busy) throw new Error("Export is running");
      await this.recover();
      return "idle";
    }
    const { type, ...request } = action;
    return (await this[saveMethods[type]](request)).state;
  }

  async perform(raw: ExportAction) {
    const action = ExportActionSchema.parse(raw);
    const state = await this.#performAction(action);
    return {
      projectId: action.projectId,
      state,
      busy: this.busy,
      pendingRecovery: this.#pendingRecovery,
      receipts: this.receipts(action.projectId)
        .slice(-100)
        .map(({ outputLocation, ...receipt }) => ({
          ...receipt,
          displayName: receiptDisplayName(outputLocation),
          profileVersion: receipt.profileVersion.slice(0, 100),
          omissions: receipt.omissions.slice(0, 100).map((omission) => omission.slice(0, 200)),
          detailsTruncated:
            receipt.profileVersion.length > 100 ||
            receipt.omissions.length > 100 ||
            receipt.omissions.some((omission) => omission.length > 200) ||
            basename(outputLocation).length > 240,
        })),
    };
  }

  saveJson(raw: unknown): Promise<{ state: PublicationState }> {
    const request = snapshotRequestSchema.parse(raw);
    return this.#publishSnapshot(request, "open_chords_json", async (snapshot) => ({
      content: Buffer.from(serializeJsonExport(snapshot), "utf8"),
      omissions: snapshot.omissions,
      profileVersion: `open_chords_json/1.0/${request.presentation}`,
    }));
  }

  saveChordPro(raw: unknown): Promise<{ state: PublicationState }> {
    const request = snapshotRequestSchema.parse(raw);
    return this.#publishSnapshot(request, "chordpro", async (snapshot) => {
      const { text, losses } = serializeChordPro(
        projectLeadSheet(snapshot, { title: snapshot.project.id }),
      );
      return {
        content: Buffer.from(text, "utf8"),
        omissions: losses,
        profileVersion: `chordpro/1.0/${request.presentation}`,
      };
    });
  }

  savePdf(raw: unknown): Promise<{ state: PublicationState }> {
    const request = snapshotRequestSchema.parse(raw);
    return this.#publishSnapshot(request, "pdf", async (snapshot) => {
      const { bytes, losses } = await renderLeadSheetPdf(
        projectLeadSheet(snapshot, { title: snapshot.project.id }),
      );
      return {
        content: bytes,
        omissions: losses,
        profileVersion: `pdf/1.0/a4/${request.presentation}`,
      };
    });
  }

  saveLrc(raw: unknown): Promise<{ state: PublicationState }> {
    const request = lrcRequestSchema.parse(raw);
    return this.#publishSnapshot(
      { ...request, presentation: "current" },
      "lrc",
      async (snapshot) => {
        const lrc = projectLrc(snapshot, { title: snapshot.project.id });
        return lrc.kind === "unavailable"
          ? null
          : {
              content: Buffer.from(lrc.text, "utf8"),
              omissions: lrc.losses,
              profileVersion: "lrc/1.0",
            };
      },
    );
  }

  #publishSnapshot(
    request: z.infer<typeof snapshotRequestSchema>,
    format: ExportFormat,
    project: (snapshot: OpenChordsJsonSnapshot) => Promise<Projection | null>,
  ): Promise<{ state: PublicationState }> {
    return this.#publishWithinBudget(request, format, async () => {
      const selected = await this.#options.library.getSnapshot(request.projectId);
      if (selected?.projectRevisionId !== request.expectedProjectRevisionId)
        throw new Error("Export requires the current writable Project revision");
      const snapshot = captureJsonExport(selected.project, { presentation: request.presentation });
      const projection = await project(snapshot);
      return (
        projection && {
          ...projection,
          omissions: [...new Set([...snapshot.omissions, ...projection.omissions])].sort(),
          activeViewHash: activeViewHash(snapshot),
        }
      );
    });
  }

  async saveArchive(raw: unknown): Promise<{ state: PublicationState | "media_unavailable" }> {
    const request = archiveRequestSchema.parse(raw);
    try {
      return await this.#publishWithinBudget(request, "project_archive", async () => {
        const project = await this.#options.library.readProject(request.projectId);
        if (project.projectRevisionId !== request.expectedProjectRevisionId)
          throw new Error("Export requires the current writable Project revision");
        const { document, omissions } = archivedProjectFor(project);
        const media = request.includeMedia
          ? await this.#readProjectRange(request.projectId)
          : undefined;
        const { archive, projectHash } = writePortableProjectArchive({
          document,
          ...(media === undefined ? {} : { media }),
        });
        return {
          activeViewHash: projectHash,
          content: archive,
          omissions,
          profileVersion: `project_archive/1.0/${request.includeMedia ? "project_range_media" : "no_media"}`,
        };
      });
    } catch (error) {
      if (error instanceof ExportMediaUnavailableError) return { state: "media_unavailable" };
      throw error;
    }
  }

  async #readProjectRange(projectId: string) {
    const media = this.#options.media;
    if (media === undefined) throw new ExportMediaUnavailableError(undefined);
    try {
      return await media.readVerifiedProjectRange(projectId, async (range) => ({
        bytes: Buffer.from(
          await range.readCanonicalPcm({
            endProjectSample: range.endSourceSample - range.startSourceSample,
            startProjectSample: 0,
          }),
        ),
        channels: 1 as const,
        encoding: "pcm_s16le" as const,
        endSourceSample: range.endSourceSample,
        sampleRate: range.sampleRate,
        sourceId: range.sourceId,
        sourceSnapshotId: range.sourceSnapshotId,
        startSourceSample: range.startSourceSample,
      }));
    } catch (error) {
      throw new ExportMediaUnavailableError(error);
    }
  }

  async #publishWithinBudget(
    request: { expectedProjectRevisionId: string; projectId: string },
    format: ExportFormat,
    prepare: () => Promise<Prepared | null>,
  ): Promise<{ state: PublicationState }> {
    try {
      return await this.#publish(request, format, prepare);
    } catch (error) {
      if (error instanceof ArchiveTooLargeError || error instanceof ExportTooLargeError)
        return { state: "too_large" };
      throw error;
    }
  }

  async #publish(
    request: { expectedProjectRevisionId: string; projectId: string },
    format: ExportFormat,
    prepare: () => Promise<Prepared | null>,
  ): Promise<{ state: PublicationState }> {
    if (this.busy) throw new Error("An export is already running");
    const controller = new AbortController();
    this.#controller = controller;
    const signal = controller.signal;
    let temporary: string | undefined;
    let journalPath: string | undefined;
    let published = false;
    try {
      const { library } = this.#options;
      const root = library.activeRoot;
      const entry = library.listProjects().find((item) => item.projectId === request.projectId);
      if (
        entry?.status !== "active" ||
        entry.compatibility !== "writable" ||
        entry.projectRevisionId !== request.expectedProjectRevisionId
      )
        throw new Error("Export requires the current writable Project revision");
      const prepared = await prepare();
      if (prepared === null) return { state: "unavailable" };
      const { content } = prepared;
      if (content.length > TARGETS[format].maxBytes) throw new ExportTooLargeError();
      signal.throwIfAborted();
      const target = await this.#options.pickTarget(format);
      signal.throwIfAborted();
      if (target === null) return { state: "cancelled" };
      const parent = await this.#validateTarget(target, format);
      const parentIdentity = await lstat(parent);
      const id = `export_${randomUUID().replaceAll("-", "")}`;
      temporary = join(parent, `.${id}.tmp`);
      const receipt = ExportReceiptSchema.parse({
        id,
        activeViewHash: prepared.activeViewHash,
        createdAt: new Date().toISOString(),
        format,
        omissions: prepared.omissions,
        outputHash: hash(content),
        outputLocation: resolve(target),
        profileVersion: prepared.profileVersion,
      });
      await mkdir(this.#journalRoot, { recursive: true, mode: 0o700 });
      const journalRootStat = await lstat(this.#journalRoot);
      if (!journalRootStat.isDirectory() || journalRootStat.isSymbolicLink())
        throw new Error("Invalid export recovery directory");
      // Persist the new directory entry itself before relying on its recovery records.
      await syncDirectory(this.#options.stateRoot);
      journalPath = join(this.#journalRoot, `${id}.json`);
      // Persist recovery intent before target publication. A receipt failure can then be retried.
      const journalContent = canonicalSerialize({
        ownerRevision: this.#options.library.projectCreationRevision(request.projectId),
        version: 1,
        libraryRoot: root,
        projectId: request.projectId,
        receipt,
      });
      if (Buffer.byteLength(journalContent) > EXPORT_JOURNAL_LIMIT) throw new ExportTooLargeError();
      await writeDurable(journalPath, journalContent);
      await syncDirectory(this.#journalRoot);
      await writeDurable(temporary, content);
      await syncDirectory(parent);
      signal.throwIfAborted();
      await this.#validateTarget(target, format);
      const currentParent = await lstat(parent);
      if (
        currentParent.dev !== parentIdentity.dev ||
        currentParent.ino !== parentIdentity.ino ||
        library.activeRoot !== root
      )
        throw new Error("Export destination changed");
      signal.throwIfAborted();
      await rename(temporary, target);
      published = true;
      temporary = undefined;
      await syncDirectory(parent);
      await library.recordExportReceipt(request.projectId, receipt);
      await rm(journalPath);
      await syncDirectory(this.#journalRoot);
      return { state: "saved" };
    } catch (error) {
      if (published) {
        this.#pendingRecovery++;
        return { state: "receipt_pending" };
      }
      if (signal.aborted) return { state: "cancelled" };
      throw error;
    } finally {
      try {
        if (!published) {
          if (temporary) await rm(temporary, { force: true });
          if (journalPath) {
            await rm(journalPath, { force: true });
            await syncDirectory(this.#journalRoot);
          }
        }
      } finally {
        this.#controller = null;
      }
    }
  }

  async recover() {
    if (this.busy) throw new Error("Export is running");
    this.#recovering = true;
    try {
      await this.#recoverPending();
    } finally {
      this.#recovering = false;
    }
  }

  async #recoverPending(cleanupOnly = false) {
    this.#pendingRecovery = 0;
    let names: string[];
    try {
      const stat = await lstat(this.#journalRoot);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Invalid export recovery directory");
      names = await readdir(this.#journalRoot);
    } catch (error) {
      if (missing(error)) return;
      this.#pendingRecovery++;
      return;
    }
    if (names.length > 1000) {
      this.#pendingRecovery = names.length;
      return;
    }
    for (const name of names) {
      const path = join(this.#journalRoot, name);
      let retired = false;
      try {
        if (!/^export_[a-f0-9]{32}\.json$/.test(name))
          throw new Error("Invalid export recovery record");
        const journal = ExportJournalSchema.parse(
          JSON.parse((await readBoundedFile(path, EXPORT_JOURNAL_LIMIT)).toString("utf8")),
        );
        const format = journal.receipt.format;
        if (
          name !== `${journal.receipt.id}.json` ||
          journal.libraryRoot !== this.#options.library.activeRoot ||
          !isExportFormat(format)
        )
          throw new Error("Export recovery identity mismatch");
        retired = this.#options.library.exportOwnerIsGone(
          journal.projectId,
          journal.ownerRevision,
          journal.receipt.createdAt,
        );
        if (cleanupOnly && !retired) {
          this.#pendingRecovery++;
          continue;
        }
        const { maxBytes } = TARGETS[format];
        const parent = await this.#validateTarget(journal.receipt.outputLocation, format, retired);
        const temporary = join(parent, `.${journal.receipt.id}.tmp`);
        if (!retired) {
          let targetMatches = false;
          try {
            targetMatches =
              hash(await readBoundedFile(journal.receipt.outputLocation, maxBytes)) ===
              journal.receipt.outputHash;
          } catch (error) {
            if (!missing(error)) throw error;
          }
          if (targetMatches)
            await this.#options.library.recordExportReceipt(journal.projectId, journal.receipt);
          else {
            // An existing Receipt is proof of a completed export even if the user later moved the file.
            const completed = this.receipts(journal.projectId).some(
              (receipt) => canonicalSerialize(receipt) === canonicalSerialize(journal.receipt),
            );
            if (!completed) {
              try {
                await lstat(temporary);
              } catch {
                throw new Error("Published export needs manual recovery");
              }
            }
          }
        }
        try {
          if (hash(await readBoundedFile(temporary, maxBytes)) !== journal.receipt.outputHash)
            throw new Error("Unverified export staging file");
          await rm(temporary);
          await syncDirectory(parent);
        } catch (error) {
          if (!missing(error)) throw error;
        }
        await rm(path);
        await syncDirectory(this.#journalRoot);
      } catch {
        // Retry staging cleanup on startup if an external volume is offline.
        // Deleted projects have no receipt to recover in the UI.
        if (!retired) this.#pendingRecovery++;
      }
    }
  }

  async #validateTarget(target: string, format: ExportFormat, stagingOnly = false) {
    if (
      !isAbsolute(target) ||
      !target.toLowerCase().endsWith(TARGETS[format].extension) ||
      basename(target).length > 240
    )
      throw new Error("Export requires an absolute target with the profile extension");
    const parent = dirname(resolve(target));
    // Reject symlinks/junctions in every component; never write through a replaced Locator.
    let current = parse(parent).root;
    for (const component of relative(current, parent).split(sep).filter(Boolean)) {
      current = join(current, component);
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Export destination is not a regular directory");
    }
    const canonicalParent = await realpath(parent);
    for (const root of [
      this.#options.stateRoot,
      this.#options.library.activeRoot,
      ...(this.#options.protectedRoots ?? []),
    ]) {
      if (nested(await realpath(root), join(canonicalParent, basename(target))))
        throw new Error("Protected export target");
    }
    if (stagingOnly) return parent;
    try {
      const stat = await lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
        throw new Error("Export target is not a regular independent file");
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return parent;
  }
}

const saveMethods = {
  save_json: "saveJson",
  save_chordpro: "saveChordPro",
  save_pdf: "savePdf",
  save_lrc: "saveLrc",
  save_archive: "saveArchive",
} as const;

function isExportFormat(format: string): format is ExportFormat {
  return Object.hasOwn(TARGETS, format);
}

async function writeDurable(path: string, content: Buffer | string) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}
