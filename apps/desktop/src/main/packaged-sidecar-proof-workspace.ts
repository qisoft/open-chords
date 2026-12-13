import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { throwCombinedFailures } from "./packaged-sidecar-proof-failures.ts";
import {
  isExpectedWindowsProfileRoot,
  isExpectedWindowsRuntimeRoot,
} from "./windows-app-container-path.ts";

const WORKSPACE_FAILURE_CODES = [
  "cleanup_failed",
  "setup_prepare_failed",
  "setup_response_failed",
  "setup_validation_failed",
  "setup_workspace_failed",
] as const;

type WorkspaceFailureCode = (typeof WORKSPACE_FAILURE_CODES)[number];

class PackagedWorkspaceFailure extends Error {
  readonly code: WorkspaceFailureCode;

  constructor(code: WorkspaceFailureCode, options?: ErrorOptions) {
    super(code, options);
    this.name = "PackagedWorkspaceFailure";
    this.code = code;
  }
}

export interface PreparedPackagedWorkspace {
  cleanup(): void;
  runtimeRoot: string;
  windowsProfile?: string;
  workspace: string;
}

export function packagedWorkspaceFailureCode(cause: unknown): WorkspaceFailureCode | undefined {
  return cause instanceof PackagedWorkspaceFailure ? cause.code : undefined;
}

export function preparePackagedWorkspace(
  platform: "darwin" | "win32",
  helperPath: string,
  packagedRuntimeRoot: string | null,
  identifier: string = randomUUID(),
): PreparedPackagedWorkspace {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(identifier))
    throw new Error("Invalid workspace identity");
  if (platform === "darwin") {
    if (!packagedRuntimeRoot) throw Error("Missing embedded runtime");
    const workspace = join(
      homedir(),
      "Library",
      "Containers",
      "io.github.qisoft.open-chords.analysis-service",
      "Data",
      "jobs",
      identifier,
    );
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    return {
      cleanup: () => rmSync(workspace, { force: true, recursive: true }),
      runtimeRoot: packagedRuntimeRoot,
      workspace,
    };
  }
  const profile = `OpenChords.Analysis.${identifier}`;
  let reportedRoots: string[];
  try {
    reportedRoots = execFileSync(helperPath, [`--prepare=${profile}`], {
      encoding: "utf8",
      env: {},
      windowsHide: true,
    })
      .trim()
      .split(/\r?\n/);
  } catch (cause) {
    throwCombinedFailures(
      "AppContainer profile preparation and cleanup failed",
      {
        cause: new PackagedWorkspaceFailure("setup_prepare_failed", {
          cause: packagedProcessFailureStatus(cause),
        }),
      },
      privateCleanupFailures(destroyWindowsProfile(helperPath, profile)),
    );
    throw new PackagedWorkspaceFailure("setup_prepare_failed");
  }
  if (reportedRoots.length !== 3) {
    throwCombinedFailures(
      "AppContainer profile response and cleanup failed",
      { cause: new PackagedWorkspaceFailure("setup_response_failed") },
      privateCleanupFailures(destroyWindowsProfile(helperPath, profile)),
    );
    throw new PackagedWorkspaceFailure("setup_response_failed");
  }
  const reportedProfileRoot = reportedRoots[0]!;
  const reportedLocalAppDataRoot = reportedRoots[1]!;
  const reportedRuntimeRoot = reportedRoots[2]!;
  const localAppDataRoot = canonicalWindowsLocalAppDataRoot(reportedLocalAppDataRoot);
  const profileRoot = canonicalWindowsProfileRoot(reportedProfileRoot, localAppDataRoot);
  const runtimeRoot = canonicalWindowsRuntimeRoot(reportedRuntimeRoot, localAppDataRoot, profile);
  if (profileRoot === null || runtimeRoot === null) {
    throwCombinedFailures(
      "AppContainer profile validation and cleanup failed",
      { cause: new PackagedWorkspaceFailure("setup_validation_failed") },
      privateCleanupFailures(destroyWindowsProfile(helperPath, profile)),
    );
    throw new PackagedWorkspaceFailure("setup_validation_failed");
  }
  const workspace = join(profileRoot, "jobs", identifier);
  try {
    // A verified archive may instead be extracted directly into the private runtime.
    if (packagedRuntimeRoot) cpSync(packagedRuntimeRoot, runtimeRoot, { recursive: true });
    mkdirSync(workspace, { recursive: true });
  } catch {
    throwCombinedFailures(
      "AppContainer workspace setup and cleanup failed",
      { cause: new PackagedWorkspaceFailure("setup_workspace_failed") },
      privateCleanupFailures(destroyWindowsProfile(helperPath, profile)),
    );
  }
  return {
    cleanup() {
      throwCombinedFailures(
        "AppContainer profile cleanup failed",
        undefined,
        destroyWindowsProfile(helperPath, profile),
      );
    },
    runtimeRoot,
    windowsProfile: profile,
    workspace,
  };
}

/** Recovery accepts only an opaque identity in the fixed native workspace namespace. */
export function cleanupPackagedWorkspace(
  platform: "darwin" | "win32",
  helperPath: string,
  identifier: string,
) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(identifier))
    throw new Error("Invalid workspace identity");
  if (platform === "darwin") {
    rmSync(
      join(
        homedir(),
        "Library",
        "Containers",
        "io.github.qisoft.open-chords.analysis-service",
        "Data",
        "jobs",
        identifier,
      ),
      { force: true, recursive: true },
    );
  } else {
    throwCombinedFailures(
      "AppContainer recovery cleanup failed",
      undefined,
      privateCleanupFailures(
        destroyWindowsProfile(helperPath, `OpenChords.Analysis.${identifier}`),
      ),
    );
  }
}

function canonicalWindowsLocalAppDataRoot(reportedRoot: string): string | null {
  try {
    return realpathSync(reportedRoot);
  } catch {
    return null;
  }
}

function canonicalWindowsProfileRoot(
  reportedRoot: string,
  localAppDataRoot: string | null,
): string | null {
  if (localAppDataRoot === null) return null;
  try {
    const packagesRoot = realpathSync(join(localAppDataRoot, "Packages"));
    const profileRoot = realpathSync(reportedRoot);
    return isExpectedWindowsProfileRoot(profileRoot, packagesRoot) ? profileRoot : null;
  } catch {
    return null;
  }
}

function canonicalWindowsRuntimeRoot(
  reportedRoot: string,
  localAppDataRoot: string | null,
  profile: string,
): string | null {
  if (localAppDataRoot === null) return null;
  try {
    const runtimeRoot = realpathSync(reportedRoot);
    return isExpectedWindowsRuntimeRoot(runtimeRoot, localAppDataRoot, profile)
      ? runtimeRoot
      : null;
  } catch {
    return null;
  }
}

function privateCleanupFailures(failures: readonly unknown[]): PackagedWorkspaceFailure[] {
  return failures.map(
    (cause) =>
      new PackagedWorkspaceFailure("cleanup_failed", {
        cause: packagedProcessFailureStatus(cause),
      }),
  );
}

function destroyWindowsProfile(helperPath: string, profile: string): unknown[] {
  const failures: unknown[] = [];
  try {
    execFileSync(helperPath, [`--destroy=${profile}`], {
      env: {},
      windowsHide: true,
    });
  } catch (cause) {
    failures.push(cause);
  }
  return failures;
}

/** Keep only numeric exit status or fixed spawn codes, never process paths or output. */
export function packagedProcessFailureStatus(cause: unknown) {
  const status: unknown =
    cause instanceof Error ? Object.getOwnPropertyDescriptor(cause, "status")?.value : undefined;
  const code: unknown =
    cause instanceof Error ? Object.getOwnPropertyDescriptor(cause, "code")?.value : undefined;
  const exitCode = typeof status === "number" && Number.isSafeInteger(status) ? status : null;
  const spawnCodes = new Set(["ENOENT", "EACCES", "EPERM", "EINVAL", "E2BIG", "ENOMEM"]);
  return {
    exitCode,
    ...(exitCode === null && typeof code === "string" && spawnCodes.has(code) ? { code } : {}),
  };
}
