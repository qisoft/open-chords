import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  DESKTOP_IPC_PROTOCOL,
  DESKTOP_IPC_VERSION,
  ProjectEventSchema,
} from "@open-chords/contracts";
import { app, dialog, shell, powerMonitor, type BrowserWindow, type WebContents } from "electron";

import {
  EXPECTED_ACQUISITION_MANIFEST_SHA256,
  EXPECTED_ACQUISITION_POLICY_SHA256,
} from "./acquisition-build-metadata.ts";
import {
  AcquisitionJobsOpenError,
  openAcquisitionJobs,
  type AcquisitionJobs,
} from "./acquisition-jobs.ts";
import { acquisitionProofFailureChain } from "./acquisition-proof-diagnostics.ts";
import { EXPECTED_ALIGNMENT_MANIFEST_SHA256 } from "./alignment-build-metadata.ts";
import { ALIGNMENT_PACKS } from "./alignment-packs.ts";
import { inspectAlignmentRuntime, packagedAlignmentRuntimeRoot } from "./alignment-runtime.ts";
import { openAlignmentService, type AlignmentService } from "./alignment-service.ts";
import { createContainedAlignmentWorker, recoverAlignmentWorkspaces } from "./alignment-worker.ts";
import { EXPECTED_CONTAINMENT_MANIFEST_SHA256 } from "./containment-build-metadata.ts";
import { blockCpuWorkAfterIncompleteCleanup } from "./cpu-work.ts";
import { CLEANUP_ARGUMENT, runDataCleanup } from "./data-cleanup.ts";
import { installDesktopIpc, publishProjectEvent } from "./desktop-ipc.ts";
import { FusionStore } from "./fusion-store.ts";
import { LocalMediaService } from "./local-media.ts";
import { openLyricsDiscovery, type LyricsDiscovery } from "./lyrics-discovery.ts";
import { ManualUpdates } from "./manual-updates.ts";
import { createMediaCleanupBeforeQuitHandler } from "./media-shutdown.ts";
import { openModelStore, type ModelStore } from "./model-store.ts";
import { openNetworkMode } from "./network-mode.ts";
import { openOfflineMediaCache } from "./offline-media-cache.ts";
import { runPackagedAcquisitionProof } from "./packaged-acquisition-proof.ts";
import { PACKAGED_ARCHIVE_PROOF_ARGUMENT } from "./packaged-archive-proof-constants.ts";
import { runPackagedArchiveProof } from "./packaged-archive-proof.ts";
import { PACKAGED_EXPORT_PROOF_ARGUMENT, runPackagedExportProof } from "./packaged-export-proof.ts";
import { PACKAGED_SIDECAR_PROOF_ARGUMENT } from "./packaged-sidecar-proof-constants.ts";
import { packagedProofFailureCode, runPackagedSidecarProof } from "./packaged-sidecar-proof.ts";
import { ARCHIVE_EXTENSION } from "./project-archive-format.ts";
import { ProjectArchiveImports } from "./project-archive-imports.ts";
import { exportTarget, openProjectExports, type ProjectExports } from "./project-exports.ts";
import { openProjectLibrary } from "./project-library.ts";
import { ProjectRecovery } from "./project-recovery.ts";
import { installRendererProtocol, registerRendererScheme } from "./renderer-protocol.ts";
import {
  PRIMARY_RENDERER_SECURITY_CONFIGURATION,
  type DesktopSecurityConfiguration,
} from "./renderer-security.ts";
import { createDesktopWindow, hardenWebContents } from "./shell.ts";
import { EXPECTED_SIDECAR_MANIFEST_SHA256 } from "./sidecar-build-metadata.ts";
import { recognizeChords } from "./song-recognition.ts";
import { presentDesktopWindow } from "./window-lifecycle.ts";
import { createYouTubeImportLog } from "./youtube-import-log.ts";
import { IsolatedYouTubePlayer, isYouTubePlayerSession } from "./youtube-player.ts";
import { YouTubeService } from "./youtube-service.ts";
import { openYouTubeSong } from "./youtube-song.ts";
import { YouTubeMetadata } from "./youtube-source.ts";

if (
  process.argv.includes(PACKAGED_SIDECAR_PROOF_ARGUMENT) ||
  process.argv.includes("--open-chords-acquisition-proof") ||
  process.argv.includes(PACKAGED_EXPORT_PROOF_ARGUMENT) ||
  process.argv.includes(PACKAGED_ARCHIVE_PROOF_ARGUMENT)
) {
  // Electron otherwise opens a modal error dialog, hiding native CI failures
  // behind the outer process timeout. Never continue after an uncaught error.
  process.on("uncaughtException", (error) => {
    const allowedCodes = new Set([
      "ABORT_ERR",
      "EACCES",
      "ECONNRESET",
      "ENOENT",
      "EPERM",
      "EPIPE",
      "ERR_INVALID_ARG_TYPE",
      "ERR_INVALID_STATE",
      "ERR_OUT_OF_RANGE",
      "ERR_STREAM_DESTROYED",
    ]);
    const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value;
    const kind =
      error instanceof TypeError
        ? "TypeError"
        : error instanceof RangeError
          ? "RangeError"
          : error instanceof SyntaxError
            ? "SyntaxError"
            : error instanceof AggregateError
              ? "AggregateError"
              : "Error";
    try {
      writeSync(
        2,
        `Packaged sidecar proof uncaught: ${kind}.${typeof code === "string" && allowedCodes.has(code) ? code : "unknown"}\n`,
      );
    } finally {
      app.exit(1);
    }
  });
  process.stderr.write("Packaged sidecar proof stage: application_started\n");
  void app
    .whenReady()
    .then(
      process.argv.includes(PACKAGED_EXPORT_PROOF_ARGUMENT) ||
        process.argv.includes(PACKAGED_ARCHIVE_PROOF_ARGUMENT)
        ? async () => {
            const stateRoot = app.getPath("userData");
            const exports = await runPackagedExportProof(
              stateRoot,
              process.argv.includes(PACKAGED_EXPORT_PROOF_ARGUMENT),
            );
            const report = process.argv.includes(PACKAGED_ARCHIVE_PROOF_ARGUMENT)
              ? await runPackagedArchiveProof(stateRoot)
              : exports;
            process.stdout.write(`${JSON.stringify(report)}\n`);
          }
        : process.argv.includes("--open-chords-acquisition-proof")
          ? runPackagedAcquisitionProof
          : runPackagedSidecarProof,
    )
    .then(
      () => app.exit(0),
      (cause: unknown) => {
        process.stderr.write(`Packaged sidecar proof failed: ${packagedProofFailureCode(cause)}\n`);
        app.exit(1);
      },
    );
} else if (process.argv.includes(CLEANUP_ARGUMENT)) {
  // No Library, IPC, model downloads or media workers are opened in this mode.
  if (!app.requestSingleInstanceLock()) {
    void app.whenReady().then(async () => {
      await dialog.showMessageBox({
        type: "warning",
        message: "Quit Open Chords before cleaning up data",
        buttons: ["Close"],
      });
      app.exit(1);
      return undefined;
    });
  } else {
    void app.whenReady().then(async () => {
      try {
        const cleanup = await runDataCleanup(app.getPath("userData"), async (request) => {
          const result = await dialog.showMessageBox({
            type: request.kind === "result" ? "info" : "warning",
            message: request.message,
            detail: request.detail,
            buttons:
              request.kind === "result"
                ? ["Close"]
                : request.kind === "category"
                  ? ["Preserve category", "Select for deletion"]
                  : ["Cancel", "Permanently delete"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            ...(request.kind === "result"
              ? {}
              : {
                  checkboxLabel:
                    request.kind === "category"
                      ? "I confirm deletion of this category and its listed locations"
                      : "I understand that the selected data cannot be recovered",
                  checkboxChecked: false,
                }),
          });
          return result.response === 1 && result.checkboxChecked;
        });
        app.exit(cleanup?.failed.length ? 1 : 0);
      } catch {
        await dialog.showMessageBox({
          type: "error",
          message: "Cleanup could not proceed",
          detail:
            "Data may have changed, a location may be unsafe, or interrupted work may require recovery. Open Open Chords normally to recover interrupted work, quit it, then inspect and confirm cleanup again. No automatic retry was performed.",
          buttons: ["Close"],
        });
        app.exit(1);
      }
      return undefined;
    });
  }
} else {
  if (process.platform === "win32") app.setAppUserModelId("io.github.qisoft.open-chords");
  registerRendererScheme();

  const MEDIA_CLEANUP_TIMEOUT_MS = 30_000;
  const ownsSingleInstance = app.requestSingleInstanceLock();
  let updates: ManualUpdates | null = null;
  let fusion: FusionStore | undefined;
  let modelStore: ModelStore | null = null;
  let alignmentService: AlignmentService | null = null;
  let lyricsDiscovery: LyricsDiscovery | null = null;
  let youtube: YouTubeService | null = null;
  let acquisition: AcquisitionJobs | null = null;
  let projectExports: ProjectExports | null = null;
  let mainWindow: BrowserWindow | null = null;
  let localMediaAuthority: LocalMediaService | null = null;
  const rendererContexts = new Map<
    number,
    {
      generationId: string;
      security: DesktopSecurityConfiguration;
    }
  >();

  if (!ownsSingleInstance) {
    app.quit();
  } else {
    app.on(
      "before-quit",
      createMediaCleanupBeforeQuitHandler({
        dispose: async () => {
          updates?.cancel();
          projectExports?.cancel();
          await youtube?.close();
          try {
            await Promise.all([acquisition?.close(), fusion?.close()]);
          } finally {
            try {
              await alignmentService?.dispose();
            } finally {
              await localMediaAuthority?.dispose();
            }
          }
        },
        exitWithFailure: () => app.exit(1),
        quit: () => app.quit(),
        timeoutMs: MEDIA_CLEANUP_TIMEOUT_MS,
      }),
    );
    app.on("web-contents-created", (_event, contents) => {
      if (!isYouTubePlayerSession(contents.session)) hardenWebContents(contents);
    });
    app.on("second-instance", () => {
      void desktopReady.then(() => presentDesktopWindow(getOrCreateWindow()));
    });

    app.on("activate", () => {
      void desktopReady.then(() => presentDesktopWindow(getOrCreateWindow()));
    });

    app.on("window-all-closed", () => {
      lyricsDiscovery?.cancel();
      updates?.cancel();
      modelStore?.cancel();
      if (process.platform !== "darwin") app.quit();
    });

    let startupStage = "library";
    const startupDiagnostics = process.argv.includes("--open-chords-startup-diagnostics");
    function recordStartupStage(stage: string) {
      startupStage = stage;
      if (startupDiagnostics) console.info(`Desktop startup stage: ${stage}`);
    }
    const desktopReady = app
      .whenReady()
      .then(async () => {
        recordStartupStage("library");
        const projectLibrary = await openProjectLibrary({ stateRoot: app.getPath("userData") });
        const stateRoot = app.getPath("userData");
        recordStartupStage("network_mode");
        const network = await openNetworkMode(stateRoot);
        const packagedNativeRoot =
          process.platform === "darwin"
            ? join(
                process.resourcesPath,
                "../XPCServices/OpenChordsAnalysisService.xpc/Contents/Resources",
              )
            : process.resourcesPath;
        const acquisitionContainment = {
          containmentRoot: app.isPackaged
            ? join(process.resourcesPath, "containment")
            : join(app.getAppPath(), "dist/containment"),
          containmentManifestHash: EXPECTED_CONTAINMENT_MANIFEST_SHA256,
          ...(app.isPackaged && process.platform === "darwin"
            ? { bridgePath: join(process.resourcesPath, "../MacOS/open-chords-containment-bridge") }
            : {}),
        };
        const validationRuntime = {
          ...acquisitionContainment,
          runtimeRoot: app.isPackaged
            ? join(packagedNativeRoot, "open-chords-analysis")
            : join(app.getAppPath(), "dist/analysis-sidecar/open-chords-analysis"),
          runtimeManifestHash: EXPECTED_SIDECAR_MANIFEST_SHA256,
        };
        const importLog = createYouTubeImportLog(stateRoot);
        try {
          acquisition = await openAcquisitionJobs({
            trace: importLog.trace,
            stateRoot,
            network,
            library: projectLibrary,
            policyHash: EXPECTED_ACQUISITION_POLICY_SHA256,
            runtime: {
              ...acquisitionContainment,
              runtimeRoot: app.isPackaged
                ? join(packagedNativeRoot, "open-chords-acquisition")
                : join(app.getAppPath(), "dist/acquisition-runtime/open-chords-acquisition"),
              runtimeManifestHash: EXPECTED_ACQUISITION_MANIFEST_SHA256,
            },
            validation: validationRuntime,
          });
        } catch (error) {
          const code =
            error instanceof AcquisitionJobsOpenError ? error.code : "cleanup_unverified";
          if (code === "cleanup_unverified") blockCpuWorkAfterIncompleteCleanup();
          importLog.trace(`initialization_error=${code}`);
          console.warn(`Acquisition unavailable: ${code}`);
        }
        lyricsDiscovery = await openLyricsDiscovery({ stateRoot, network });
        const metadata = new YouTubeMetadata({ network });
        const songOptions = acquisition && {
          trace: importLog.trace,
          acquisition,
          library: projectLibrary,
          metadata,
          runtime: validationRuntime,
          stateRoot,
        };
        const offlineCache = await openOfflineMediaCache({ stateRoot });
        youtube = new YouTubeService({
          offlineCache,
          analyzeSong: async (id, signal) => {
            const snapshot = await projectLibrary.getSnapshot(id);
            if (!snapshot) return false;
            const { activeView, editLayers, lyricsAlignments } = snapshot.project;
            if (
              editLayers.some(
                (layer) => layer.id === activeView?.editLayerId && layer.transactions.length,
              ) ||
              lyricsAlignments.some(
                (item) => item.id === activeView?.lyricsAlignmentId && item.provenance?.recipe,
              )
            )
              return false;
            return recognizeChords(
              { runtime: validationRuntime, library: projectLibrary, stateRoot, signal },
              id,
              localMedia,
              async (revisionId) => {
                const current = await projectLibrary.getSnapshot(id);
                if (!current || current.project.activeView?.analysisRevisionId === revisionId)
                  return;
                const describe = (key: string | undefined) => {
                  const events =
                    current.project.analysisRevisions.find((item) => item.id === key)?.timeline
                      .chordEvents ?? [];
                  return (
                    events.length +
                    " chord events. First changes at " +
                    events
                      .slice(1, 5)
                      .map((e) => (e.startSample / current.project.sampleRate).toFixed(1) + "s")
                      .join(", ")
                  );
                };
                signal.throwIfAborted();
                const choice = await dialog.showMessageBox(getOrCreateWindow(), {
                  message: "Use the new chord analysis?",
                  detail:
                    "Current · " +
                    describe(current.project.activeView?.analysisRevisionId) +
                    "\nNew · " +
                    describe(revisionId) +
                    "\nBoth versions are saved. Switching may require reviewing your practice loop.",
                  buttons: ["Keep current", "Use new analysis"],
                  defaultId: 0,
                  cancelId: 0,
                  signal,
                });
                signal.throwIfAborted();
                if (choice.response === 1)
                  await projectLibrary.activateSongRevision(
                    id,
                    current.projectRevisionId,
                    revisionId,
                  );
              },
            ).catch(() => false);
          },
          openSong: async (url, onStage, signal, saveOffline, confirmChangedAudio) => {
            importLog.trace(
              `import_started platform=${process.platform} arch=${process.arch} policy=${EXPECTED_ACQUISITION_POLICY_SHA256}`,
            );
            if (!songOptions) {
              importLog.trace("importer_unavailable");
              return { songMessage: "The audio importer is unavailable in this build." };
            }
            try {
              return await openYouTubeSong(
                {
                  ...songOptions,
                  onStage,
                  signal,
                  media: localMedia,
                  saveOffline,
                  ...(confirmChangedAudio ? { confirmChangedAudio } : {}),
                },
                url,
              );
            } catch (error) {
              importLog.trace(`import_error=${acquisitionProofFailureChain(error)}`);
              throw error;
            }
          },
          openImportLog: async () => {
            if (await shell.openPath(importLog.path))
              throw new Error("Import log could not be opened");
          },
          ...(acquisition ? { acquisition } : {}),
          library: projectLibrary,
          network,
          metadata,
          player: new IsolatedYouTubePlayer(),
          openExternal: (url) => shell.openExternal(url),
        });
        updates = new ManualUpdates({
          network,
          currentVersion: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          openExternal: (url) => shell.openExternal(url),
        });
        const runtimeRoot = app.isPackaged
          ? packagedAlignmentRuntimeRoot(process.resourcesPath)
          : join(app.getAppPath(), "dist/alignment-runtime/open-chords-alignment");
        let runtimeInspection: ReturnType<typeof inspectAlignmentRuntime> | undefined;
        function getRuntime() {
          if (!runtimeInspection) {
            if (startupDiagnostics) console.info("Alignment runtime inspection started");
            runtimeInspection = inspectAlignmentRuntime(
              runtimeRoot,
              EXPECTED_ALIGNMENT_MANIFEST_SHA256,
            );
          }
          return runtimeInspection;
        }
        recordStartupStage("model_store");
        modelStore = await openModelStore({
          stateRoot,
          packs: ALIGNMENT_PACKS,
          runtime: async () => {
            const runtime = await getRuntime();
            return runtime.available ? runtime.id : undefined;
          },
          network,
        });
        const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "dist");
        fusion = await FusionStore.open(stateRoot, network, join(resources, "fusion"));
        const localMedia = new LocalMediaService({
          offlineCache,
          library: projectLibrary,
          pickFile: async () => {
            const result = await dialog.showOpenDialog(getOrCreateWindow(), {
              filters: [{ extensions: ["wav", "wave"], name: "Wave audio" }],
              properties: ["openFile"],
            });
            return result.canceled || result.filePaths.length !== 1 ? null : result.filePaths[0]!;
          },
        });
        localMediaAuthority = localMedia;
        recordStartupStage("exports");
        projectExports = await openProjectExports({
          library: projectLibrary,
          media: localMedia,
          stateRoot,
          protectedRoots: [app.getAppPath(), process.resourcesPath, dirname(process.execPath)],
          pickTarget: async (format) => {
            const { label, extension } = exportTarget(format);
            const result = await dialog.showSaveDialog(getOrCreateWindow(), {
              title: `Export ${label}`,
              defaultPath: `Open Chords.${extension}`,
              filters: [{ name: label, extensions: [extension] }],
            });
            return result.canceled ? null : result.filePath;
          },
        });
        recordStartupStage("archive_cache");
        const archiveImports = new ProjectArchiveImports({
          cache: offlineCache,
          library: projectLibrary,
          pickArchive: async () => {
            const result = await dialog.showOpenDialog(getOrCreateWindow(), {
              filters: [
                { name: "Portable Project Archive", extensions: [ARCHIVE_EXTENSION.slice(1)] },
              ],
              properties: ["openFile"],
              title: "Import Portable Project Archive",
            });
            return result.canceled || result.filePaths.length !== 1 ? null : result.filePaths[0]!;
          },
        });
        try {
          await recoverAlignmentWorkspaces({
            stateRoot,
            containmentRoot: app.isPackaged
              ? join(process.resourcesPath, "containment")
              : join(app.getAppPath(), "dist/containment"),
            containmentManifestHash: EXPECTED_CONTAINMENT_MANIFEST_SHA256,
            ...(app.isPackaged && process.platform === "darwin"
              ? {
                  bridgePath: join(
                    process.resourcesPath,
                    "../MacOS/open-chords-containment-bridge",
                  ),
                }
              : {}),
          });
          alignmentService = await openAlignmentService({
            fusion,
            containment: {
              root: join(resources, "containment"),
              hash: EXPECTED_CONTAINMENT_MANIFEST_SHA256,
            },
            runtimeManifestHash: EXPECTED_ALIGNMENT_MANIFEST_SHA256,
            stateRoot,
            modelStore,
            packs: ALIGNMENT_PACKS,
            library: projectLibrary,
            media: localMedia,
            worker: createContainedAlignmentWorker({
              stateRoot,
              runtimeRoot,
              runtimeManifestHash: EXPECTED_ALIGNMENT_MANIFEST_SHA256,
              containmentRoot: app.isPackaged
                ? join(process.resourcesPath, "containment")
                : join(app.getAppPath(), "dist/containment"),
              containmentManifestHash: EXPECTED_CONTAINMENT_MANIFEST_SHA256,
              ...(app.isPackaged && process.platform === "darwin"
                ? {
                    bridgePath: join(
                      process.resourcesPath,
                      "../MacOS/open-chords-containment-bridge",
                    ),
                  }
                : {}),
              modelStore,
              media: localMedia,
            }),
          });
        } catch {
          // Preserve the desktop and project access, but never start another
          // native workload when interrupted workspace cleanup is unverified.
          blockCpuWorkAfterIncompleteCleanup();
          alignmentService = null;
        }
        installRendererProtocol(join(__dirname, "../renderer"), localMedia);
        powerMonitor.on("suspend", () => {
          void youtube?.setSuspended(true);
          void alignmentService?.setSuspended(true).catch(() => app.exit(1));
        });
        powerMonitor.on("resume", () => {
          void youtube?.setSuspended(false);
          void alignmentService?.setSuspended(false).catch(() => app.exit(1));
        });
        projectLibrary.subscribe(({ projectId, projectRevisionId, sequence }) => {
          const window = mainWindow;
          if (window === null || window.isDestroyed()) return;
          const rendererContext = rendererContexts.get(window.webContents.id);
          if (rendererContext === undefined) return;
          publishProjectEvent(
            window.webContents,
            ProjectEventSchema.parse({
              generationId: rendererContext.generationId,
              projectId,
              projectRevisionId,
              protocol: DESKTOP_IPC_PROTOCOL,
              protocolVersion: DESKTOP_IPC_VERSION,
              sequence,
              type: "project.changed",
            }),
          );
        });
        installDesktopIpc(projectLibrary, {
          updates,
          recovery: new ProjectRecovery(projectLibrary),
          archives: archiveImports,
          exports: projectExports,
          youtube,
          ...(alignmentService ? { alignment: alignmentService } : {}),
          models: {
            store: modelStore,
            fusion,
            network,
            getRuntime,
            references: () => projectLibrary.listModelReferences(),
          },
          lyrics: { discovery: lyricsDiscovery, openExternal: (url) => shell.openExternal(url) },
          mediaAuthority: localMedia,
          onSenderAction: (_action, sender) => replaceCompromisedRenderer(sender),
          rendererContextFor: (sender) => rendererContexts.get(sender.id) ?? null,
        });
        recordStartupStage("renderer");
        getOrCreateWindow();
        recordStartupStage("window_created");
        return undefined;
      })
      .catch((cause: unknown) => {
        const rawCode: unknown =
          cause instanceof Error
            ? Object.getOwnPropertyDescriptor(cause, "code")?.value
            : undefined;
        const allowedCodes = new Set(["ENOENT", "EACCES", "EPERM", "ENOSPC", "EINVAL", "EIO"]);
        const code = typeof rawCode === "string" && allowedCodes.has(rawCode) ? rawCode : "unknown";
        // Only fixed stages/codes are logged; exception messages may contain private paths or content.
        console.error(`Desktop startup failed: ${startupStage}.${code}`);
        app.exit(1);
      });
  }

  function getOrCreateWindow() {
    if (mainWindow === null || mainWindow.isDestroyed()) {
      lyricsDiscovery?.cancel();
      updates?.cancel();
      modelStore?.cancel();
      const generationId = `generation_${randomUUID().replaceAll("-", "")}`;
      const window = createDesktopWindow(generationId);
      localMediaAuthority?.activateGeneration(generationId);
      mainWindow = window;
      const webContentsId = window.webContents.id;
      rendererContexts.set(webContentsId, {
        generationId,
        security: {
          ...PRIMARY_RENDERER_SECURITY_CONFIGURATION,
          persistentSession: window.webContents.session.isPersistent(),
        },
      });
      window.webContents.once("destroyed", () => {
        revokeRendererGeneration(webContentsId);
      });
      window.once("closed", () => {
        if (mainWindow === window) mainWindow = null;
      });
    }
    return mainWindow;
  }

  function replaceCompromisedRenderer(sender: WebContents): void {
    const isMainRenderer = mainWindow?.webContents === sender;
    revokeRendererGeneration(sender.id);
    if (!sender.isDestroyed()) sender.close({ waitForBeforeUnload: false });
    if (isMainRenderer) {
      mainWindow = null;
      queueMicrotask(() => getOrCreateWindow());
    }
  }

  function revokeRendererGeneration(webContentsId: number): void {
    projectExports?.cancel();
    youtube?.cancel();
    lyricsDiscovery?.cancel();
    updates?.cancel();
    modelStore?.cancel();
    const context = rendererContexts.get(webContentsId);
    rendererContexts.delete(webContentsId);
    if (context !== undefined && localMediaAuthority !== null) {
      void localMediaAuthority.revokeGeneration(context.generationId).catch(() => app.exit(1));
    }
  }
}
