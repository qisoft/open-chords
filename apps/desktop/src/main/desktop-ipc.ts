import {
  DESKTOP_IPC_CHANNELS,
  type DesktopCommand,
  type ProjectEvent,
  ProjectEventSchema,
} from "@open-chords/contracts";
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";

import type { AlignmentService } from "./alignment-service.ts";
import {
  DesktopCommandGateway,
  type ModelGatewayService,
  type DesktopGatewayAction,
  type DesktopSenderContext,
  type LocalMediaAuthority,
  type ProjectAuthority,
} from "./desktop-command-gateway.ts";
import type { LyricsDiscovery } from "./lyrics-discovery.ts";
import type { ManualUpdates } from "./manual-updates.ts";
import type { ProjectArchiveImports } from "./project-archive-imports.ts";
import type { ProjectExports } from "./project-exports.ts";
import type { ProjectRecovery } from "./project-recovery.ts";
import type { YouTubeService } from "./youtube-service.ts";

type CommandType = DesktopCommand["type"];

const commandChannels = [
  [DESKTOP_IPC_CHANNELS.recoveryPerform, "recovery.perform"],
  [DESKTOP_IPC_CHANNELS.updatesPerform, "updates.perform"],
  [DESKTOP_IPC_CHANNELS.youtubePerform, "youtube.perform"],
  [DESKTOP_IPC_CHANNELS.exportsPerform, "exports.perform"],
  [DESKTOP_IPC_CHANNELS.archivesImport, "archives.import"],
  [DESKTOP_IPC_CHANNELS.alignmentPerform, "alignment.perform"],
  [DESKTOP_IPC_CHANNELS.modelsPerform, "models.perform"],
  [DESKTOP_IPC_CHANNELS.lyricsPerform, "lyrics.perform"],
  [DESKTOP_IPC_CHANNELS.projectAddLyrics, "project.add_lyrics"],
  [DESKTOP_IPC_CHANNELS.projectChangePractice, "project.change_practice"],
  [DESKTOP_IPC_CHANNELS.projectChangeEditHistory, "project.change_edit_history"],
  [DESKTOP_IPC_CHANNELS.mediaCreateProject, "media.create_project"],
  [DESKTOP_IPC_CHANNELS.mediaOpenPlayback, "media.open_playback"],
  [DESKTOP_IPC_CHANNELS.mediaPickLocalFile, "media.pick_local_file"],
  [DESKTOP_IPC_CHANNELS.mediaRelinkSource, "media.relink_source"],
  [DESKTOP_IPC_CHANNELS.shellGetSecuritySnapshot, "shell.get_security_snapshot"],
  [DESKTOP_IPC_CHANNELS.projectDeleteSong, "project.delete_song"],
  [DESKTOP_IPC_CHANNELS.projectList, "project.list"],
  [DESKTOP_IPC_CHANNELS.projectGetSnapshot, "project.get_snapshot"],
  [DESKTOP_IPC_CHANNELS.projectCommitEditTransaction, "project.commit_edit_transaction"],
] as const satisfies ReadonlyArray<readonly [string, CommandType]>;

export type DesktopIpcOptions = {
  recovery?: ProjectRecovery;
  updates?: ManualUpdates;
  archives?: ProjectArchiveImports;
  exports?: ProjectExports;
  youtube?: YouTubeService;
  alignment?: AlignmentService;
  models?: ModelGatewayService;
  lyrics?: { discovery: LyricsDiscovery; openExternal(url: string): Promise<void> };
  mediaAuthority: LocalMediaAuthority;
  onSenderAction(action: Exclude<DesktopGatewayAction, "none">, sender: WebContents): void;
  rendererContextFor(
    sender: WebContents,
  ): Pick<DesktopSenderContext, "generationId" | "security"> | null;
};

export function installDesktopIpc(authority: ProjectAuthority, options: DesktopIpcOptions): void {
  const gateway = new DesktopCommandGateway(
    authority,
    options.mediaAuthority,
    options.lyrics,
    options.models,
    options.alignment,
    options.youtube,
    options.exports,
    options.archives,
    options.updates,
    options.recovery,
  );

  for (const [channel, expectedType] of commandChannels) {
    ipcMain.handle(channel, async (event, rawCommand: unknown) => {
      const sender = senderContext(event, options.rendererContextFor(event.sender));
      const result = await gateway.execute(rawCommand, sender, expectedType);
      if (result.action !== "none") options.onSenderAction(result.action, event.sender);
      return result.response;
    });
  }
}

export function publishProjectEvent(sender: WebContents, rawEvent: ProjectEvent): void {
  const event = ProjectEventSchema.parse(rawEvent);
  if (!sender.isDestroyed()) sender.send(DESKTOP_IPC_CHANNELS.projectChanged, event);
}

function senderContext(
  event: IpcMainInvokeEvent,
  rendererContext: Pick<DesktopSenderContext, "generationId" | "security"> | null,
) {
  const senderFrame = event.senderFrame;
  const isMainFrame = senderFrame !== null && senderFrame === event.sender.mainFrame;
  return {
    frameUrl: isMainFrame ? senderFrame.url : "",
    generationId: rendererContext?.generationId ?? "generation_missing",
    isMainFrame,
    security: rendererContext?.security ?? {
      contextIsolation: false,
      nodeIntegration: true,
      persistentSession: true,
      sandbox: false,
      webSecurity: false,
    },
    senderId: event.sender.id,
  };
}
