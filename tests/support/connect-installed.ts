import type { ChildProcess } from "node:child_process";

import { chromium, errors, expect } from "@playwright/test";

// The debugging endpoint can respond before Electron has created its first window.
export async function connectInstalled(endpoint: string, child: ChildProcess) {
  function assertRunning() {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error("Installed application exited before renderer attachment");
  }
  await expect
    .poll(
      async () => {
        assertRunning();
        return fetch(`${endpoint}/json/list`)
          .then((response) => response.json())
          .catch(() => []);
      },
      { timeout: process.platform === "win32" ? 120000 : 30000 },
    )
    .toContainEqual(
      expect.objectContaining({ type: "page", url: expect.stringMatching(/^open-chords:\/\//) }),
    );
  // Reattach only before any test actions have been issued.
  const attach = (timeout: number) =>
    chromium.connectOverCDP(endpoint, { noDefaults: true, timeout });
  try {
    return await attach(10000);
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
    assertRunning();
    return attach(20000);
  }
}
