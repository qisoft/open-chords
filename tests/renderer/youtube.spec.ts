import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _electron as electron, expect, test } from "@playwright/test";

import { openProjectLibrary } from "../../apps/desktop/src/main/project-library.ts";
import { installRendererShutdownProbe } from "../support/renderer-shutdown-probe.ts";
import { installYouTubeProviderFixture } from "../support/youtube-provider-fixture.ts";
import { observeSlowYouTubeClose } from "../support/youtube-shutdown-sample.ts";

for (const [code, error] of [
  [2, "invalid_video"],
  [5, "playback_failed"],
  [100, "unavailable"],
  [101, "not_embeddable"],
  [150, "not_embeddable"],
  [153, "missing_identity"],
  [-1, "autoplay_denied"],
] as const) {
  test(`YouTube provider error ${code} is normalized as ${error}`, async () => {
    const started = performance.now();
    const probe = (
      stage: "launch" | "fixture" | "window" | "open_player" | "status" | "close" | "closed",
    ) =>
      console.log(
        `YouTube error fixture probe: code=${code} stage=${stage} duration_ms=${Math.floor(performance.now() - started)}`,
      );
    const root = mkdtempSync(join(tmpdir(), "open-chords-youtube-error-"));
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
      if (key !== "ELECTRON_RUN_AS_NODE" && value !== undefined) env[key] = value;
    probe("launch");
    const application = await electron.launch({
      args: [join(import.meta.dirname, "../.."), `--user-data-dir=${root}`],
      env,
    });
    try {
      await installRendererShutdownProbe(application);
      probe("fixture");
      await installYouTubeProviderFixture(application.context(), code);
      probe("window");
      const primary = await application.firstWindow();
      await expect(primary.getByRole("heading", { name: "Open a recording" })).toBeVisible();
      probe("open_player");
      await primary.evaluate(() =>
        window.openChords!.youtube.perform({
          type: "open_player",
          url: "https://youtu.be/aqz-KE-bpKQ",
        }),
      );
      probe("status");
      await expect
        .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })))
        .toMatchObject({ type: "youtube.result", player: { state: "error", error } });
      if (code === -1) {
        const recovered = await primary.evaluate(async () => {
          const status = await window.openChords!.youtube.perform({ type: "status" });
          if (status.type !== "youtube.result" || !status.player) throw new Error("Player missing");
          return window.openChords!.youtube.perform({
            type: "play",
            sessionId: status.player.sessionId,
          });
        });
        expect(recovered).toMatchObject({ player: { state: "playing" } });
        expect(recovered.type === "youtube.result" && recovered.player?.error).toBeUndefined();
        const player = application.windows().find((page) => page !== primary)!;
        await expect(player.getByRole("status")).toHaveText("Playback: playing");
      }
    } finally {
      probe("close");
      const stopObservation = observeSlowYouTubeClose(application.process().pid);
      try {
        await test.step("Close Electron and its isolated player", () => application.close());
      } finally {
        stopObservation();
      }
      probe("closed");
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("selecting a saved YouTube video opens that video in the player", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-chords-saved-video-"));
  const library = await openProjectLibrary({ stateRoot: root });
  await library.observeYouTubeSource("aqz-KE-bpKQ", {
    id: "metadata_saved",
    observedAt: "2026-09-09T10:00:00Z",
    provider: "youtube",
    title: "Saved song",
  });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (key !== "ELECTRON_RUN_AS_NODE" && value !== undefined) env[key] = value;
  const application = await electron.launch({
    args: [join(import.meta.dirname, "../.."), `--user-data-dir=${root}`],
    env,
  });
  try {
    await installYouTubeProviderFixture(application.context());
    const primary = await application.firstWindow();
    await primary.getByRole("button", { name: "Open YouTube video", exact: true }).click();
    await primary.getByLabel("YouTube video URL").fill("https://youtu.be/BBBBBBBBBBB");
    await primary.getByRole("button", { name: /Saved song/ }).click();
    await expect
      .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })))
      .toMatchObject({ player: { state: "ready", videoId: "aqz-KE-bpKQ" } });
    expect(application.windows()).toHaveLength(2);
  } finally {
    await application.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a slow provider status read leaves the existing player session available", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-chords-youtube-slow-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (key !== "ELECTRON_RUN_AS_NODE" && value !== undefined) env[key] = value;
  const application = await electron.launch({
    args: [join(import.meta.dirname, "../.."), `--user-data-dir=${root}`],
    env,
  });
  try {
    await installYouTubeProviderFixture(application.context());
    const primary = await application.firstWindow();
    await expect(
      primary.getByRole("button", { name: "Open YouTube video", exact: true }),
    ).toBeVisible();
    await primary.evaluate(() =>
      window.openChords!.youtube.perform({
        type: "open_player",
        url: "https://youtu.be/slow0000000",
      }),
    );
    await expect.poll(() => application.windows().length).toBe(2);
    const player = application.windows().find((page) => page !== primary)!;
    await expect(
      player.frameLocator("iframe").getByText("Deterministic provider fixture"),
    ).toBeVisible();
    expect(
      await primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })),
    ).toMatchObject({ player: { videoId: "slow0000000" } });
    expect(application.windows()).toHaveLength(2);
    await expect
      .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })))
      .toMatchObject({ player: { state: "ready", videoId: "slow0000000" } });
  } finally {
    await test.step("Close Electron and its isolated player", () => application.close());
    rmSync(root, { recursive: true, force: true });
  }
});

test("the named player API opens an unprivileged surface and Offline Mode destroys it", async () => {
  test.setTimeout(60000);
  const root = mkdtempSync(join(tmpdir(), "open-chords-youtube-player-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key !== "ELECTRON_RUN_AS_NODE" && value !== undefined) env[key] = value;
  }
  const application = await electron.launch({
    args: [join(import.meta.dirname, "../.."), `--user-data-dir=${root}`],
    env,
  });
  try {
    await installYouTubeProviderFixture(application.context());
    const primary = await application.firstWindow();
    await expect(primary.getByRole("heading", { name: "Open a recording" })).toBeVisible();
    await primary.getByRole("button", { name: "Open YouTube video", exact: true }).click();
    await primary
      .getByRole("textbox", { name: "YouTube video URL" })
      .fill("https://youtu.be/aqz-KE-bpKQ");
    await primary.getByRole("button", { name: "Open player", exact: true }).click();
    await expect
      .poll(() =>
        primary.evaluate(() =>
          window.openChords!.youtube.perform({
            type: "status",
          }),
        ),
      )
      .toMatchObject({ type: "youtube.result", player: { videoId: "aqz-KE-bpKQ" } });
    await expect.poll(() => application.windows().length).toBe(2);
    await expect
      .poll(async () => {
        const response = await primary.evaluate(() =>
          window.openChords!.youtube.perform({ type: "status" }),
        );
        return response.type === "youtube.result" ? response.player?.state : response.type;
      })
      .toBe("ready");
    const oldSession = await primary.evaluate(async () => {
      const response = await window.openChords!.youtube.perform({ type: "status" });
      return response.type === "youtube.result" ? response.player : null;
    });
    expect(oldSession).toHaveProperty("sessionId");
    await primary.getByRole("button", { name: "Close controls", exact: true }).click();
    await expect.poll(() => application.windows().length).toBe(2);
    await primary.getByRole("button", { name: "Open YouTube video", exact: true }).click();
    await expect
      .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })))
      .toMatchObject({ player: oldSession });
    expect(
      await primary.evaluate(() =>
        window.openChords!.youtube.perform({ type: "set_offline", offline: false }),
      ),
    ).toMatchObject({ player: oldSession });
    await primary.getByRole("button", { name: "Play YouTube", exact: true }).click();
    await expect(primary.getByText("Player playing", { exact: true })).toBeVisible();
    await primary.getByRole("button", { name: "Pause YouTube", exact: true }).click();
    await expect(primary.getByText("Player paused", { exact: true })).toBeVisible();
    await primary.getByRole("spinbutton", { name: "Source time in seconds" }).fill("42.5");
    await primary.getByRole("button", { name: "Seek YouTube", exact: true }).click();
    await primary.getByRole("combobox", { name: "YouTube playback speed" }).selectOption("1.5");
    await expect
      .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })))
      .toMatchObject({ player: { seconds: 42.5, rate: 1.5 } });
    const player = application.windows().find((page) => page !== primary)!;
    expect(
      await player.evaluate(async () => ({
        desktop: "openChords" in window,
        node: "require" in window || "process" in window,
        local: await fetch("open-chords://app/index.html").then(
          () => true,
          () => false,
        ),
        loopback: await fetch("http://127.0.0.1:1/private").then(
          () => true,
          () => false,
        ),
        popup: window.open("https://example.com") !== null,
      })),
    ).toEqual({ desktop: false, node: false, local: false, loopback: false, popup: false });
    const remote = player.frameLocator("iframe");
    await expect(remote.getByText("Deterministic provider fixture")).toBeVisible();
    expect(
      await remote
        .locator("body")
        .evaluate(() => "openChords" in window || "require" in window || "process" in window),
    ).toBe(false);
    if (!oldSession) throw new Error("Playback session missing");
    await primary.evaluate(() =>
      window.openChords!.youtube.perform({
        type: "open_player",
        url: "https://youtu.be/aqz-KE-bpKQ",
      }),
    );
    expect(
      await primary.evaluate(
        (sessionId) => window.openChords!.youtube.perform({ type: "seek", sessionId, seconds: 9 }),
        oldSession.sessionId,
      ),
    ).toMatchObject({ type: "desktop.error" });
    await primary.evaluate(() =>
      window.openChords!.youtube.perform({
        type: "open_player",
        url: "https://youtu.be/stall000000",
      }),
    );
    await expect
      .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })))
      .toMatchObject({ player: { state: "ready" } });
    await primary.evaluate(async () => {
      const status = await window.openChords!.youtube.perform({ type: "status" });
      if (status.type !== "youtube.result" || !status.player) throw new Error("Player missing");
      return window.openChords!.youtube.perform({
        type: "play",
        sessionId: status.player.sessionId,
      });
    });
    await expect
      .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })))
      .toMatchObject({ player: { state: "buffering" } });
    await expect
      .poll(() => primary.evaluate(() => window.openChords!.youtube.perform({ type: "status" })), {
        timeout: 18000,
      })
      .toMatchObject({ player: { state: "error", error: "network_unavailable" } });
    expect(
      await primary.evaluate(() =>
        window.openChords!.youtube.perform({ type: "set_offline", offline: true }),
      ),
    ).toMatchObject({ type: "youtube.result", offline: true, player: null });
    await expect.poll(() => application.windows().length).toBe(1);
    expect(
      await primary.evaluate(() =>
        window.openChords!.youtube.perform({
          type: "open_player",
          url: "https://youtu.be/aqz-KE-bpKQ",
        }),
      ),
    ).toMatchObject({ type: "desktop.error" });
  } finally {
    await test.step("Close Electron and its isolated player", () => application.close());
    rmSync(root, { recursive: true, force: true });
  }
});

test("acquisition history obeys Offline Mode and exposes local-file fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-chords-acquisition-ui-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (key !== "ELECTRON_RUN_AS_NODE" && value !== undefined) env[key] = value;
  const application = await electron.launch({
    args: [join(import.meta.dirname, "../.."), `--user-data-dir=${root}`],
    env,
  });
  try {
    const primary = await application.firstWindow();
    await primary.getByRole("button", { name: "Open YouTube video", exact: true }).click();
    await primary
      .getByRole("textbox", { name: "YouTube video URL" })
      .fill("https://youtu.be/aqz-KE-bpKQ");
    await primary.getByRole("checkbox", { name: "Offline Mode", exact: true }).click();
    await expect(
      primary.getByRole("checkbox", { name: "Offline Mode", exact: true }),
    ).toBeChecked();
    await primary.getByText("Recording options", { exact: true }).click();
    await expect(
      primary.getByRole("button", { name: "Acquire recording", exact: true }),
    ).toBeDisabled();
    expect(
      await primary.evaluate(() =>
        window.openChords!.youtube.perform({
          type: "acquire",
          url: "https://youtu.be/aqz-KE-bpKQ",
        }),
      ),
    ).toMatchObject({ acquisitionJobs: [{ state: "blocked", reason: "offline" }] });
    await expect(primary.getByRole("region", { name: "Acquisition jobs" })).toContainText(
      "blocked — offline",
    );
    await primary.getByRole("button", { name: "Clear failed acquisition history" }).click();
    await expect(primary.getByRole("region", { name: "Acquisition jobs" })).toHaveCount(0);
    await application.evaluate(({ dialog }) => {
      const state = globalThis as typeof globalThis & {
        releaseAcquisitionPicker?: () => void;
        acquisitionPickerCalls?: number;
      };
      state.acquisitionPickerCalls = 0;
      dialog.showOpenDialog = async () => {
        state.acquisitionPickerCalls!++;
        await new Promise<void>((resolve) => {
          state.releaseAcquisitionPicker = resolve;
        });
        return { canceled: true, filePaths: [] };
      };
    });
    await primary.getByRole("button", { name: "Open authorized local recording" }).click();
    await primary.getByRole("button", { name: "Open YouTube video", exact: true }).click();
    await expect(
      primary.getByRole("button", { name: "Open authorized local recording" }),
    ).not.toBeVisible();
    expect(
      await application.evaluate(
        () =>
          (globalThis as typeof globalThis & { acquisitionPickerCalls?: number })
            .acquisitionPickerCalls,
      ),
    ).toBe(1);
    await application.evaluate(() =>
      (
        globalThis as typeof globalThis & { releaseAcquisitionPicker?: () => void }
      ).releaseAcquisitionPicker?.(),
    );
    await expect(
      primary.getByRole("button", { name: "Open authorized local recording" }),
    ).toBeVisible();
    await application.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    });
    await primary.getByRole("button", { name: "Open authorized local recording" }).click();
    await expect(
      primary.getByRole("dialog", { name: "YouTube source", exact: true }),
    ).not.toBeVisible();
    await expect(primary.getByRole("heading", { name: "Open a recording" })).toBeVisible();
  } finally {
    await application
      .evaluate(() =>
        (
          globalThis as typeof globalThis & { releaseAcquisitionPicker?: () => void }
        ).releaseAcquisitionPicker?.(),
      )
      .catch(() => undefined);
    await application.close();
    rmSync(root, { recursive: true, force: true });
  }
});
