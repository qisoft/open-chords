import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

import { preparePackagedWorkspace } from "../apps/desktop/src/main/packaged-sidecar-proof-workspace.ts";

const launcher = resolve("dist/containment/open-chords-containment-launcher.exe");
const prepared = preparePackagedWorkspace("win32", launcher, resolve(process.argv[2]));
try {
  const { workspace, runtimeRoot, windowsProfile } = prepared;
  await new Promise((ok, fail) => {
    const child = spawn(
      launcher,
      [
        "--profile=" + windowsProfile,
        "--workspace=" + workspace,
        "--runtime-root=" + runtimeRoot,
        "--",
        join(runtimeRoot, "py", "python.exe"),
      ],
      {
        env: {},
        cwd: workspace,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        timeout: 180000,
      },
    );
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    child.stdio[3].resume();
    child.once("error", fail);
    child.once("close", (code) =>
      code === 0 ? ok() : fail(Error("Karaoke AppContainer probe exited with " + code)),
    );
  });
} finally {
  prepared.cleanup();
}
