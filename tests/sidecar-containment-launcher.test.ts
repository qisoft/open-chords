import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, it } from "vitest";

import {
  createNativeContainmentLauncher,
  type NativeContainmentBroker,
  type NativeContainmentEvidence,
  type NativeContainmentPlatform,
} from "../apps/desktop/src/main/sidecar-containment-launcher.ts";
import {
  containedExitWasAccepted,
  createBoundedSidecarStderrCapture,
  parseNativeContainmentFailure,
  parseNativeLifecyclePhase,
  parseNativeRevokeProbe,
  parseNativeRevokeTimeline,
  parseSidecarProcessFailure,
} from "../apps/desktop/src/main/sidecar-native-broker.ts";
import {
  createPromiseSidecarClient,
  createUncontainedSpawnLauncherForProof,
  parseSidecarSessionRequest,
  SidecarSessionError,
} from "../apps/desktop/src/main/sidecar-session.ts";
import {
  isExpectedWindowsProfileRoot,
  isExpectedWindowsRuntimeRoot,
} from "../apps/desktop/src/main/windows-app-container-path.ts";

const fixtureRoot = resolve("tests/fixtures");

it("assigns the Windows containment job atomically during process creation", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");

  expect(source).toContain("PROC_THREAD_ATTRIBUTE_JOB_LIST");
  expect(source).not.toContain("AssignProcessToJobObject(");
});

it("keeps required helpers inside the inherited AppContainer and job", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");

  expect(source).toContain("PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY");
  expect(source).toContain("PROCESS_CREATION_CHILD_PROCESS_OVERRIDE");
  expect(source).toContain("PROC_THREAD_ATTRIBUTE_JOB_LIST");
  expect(source).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE");
  expect(source).toContain("JOB_OBJECT_LIMIT_ACTIVE_PROCESS");
  expect(source).not.toContain("CREATE_BREAKAWAY_FROM_JOB");
});

it("accepts only the exact per-profile Windows runtime staging root", () => {
  const localAppData = String.raw`C:\Users\Alice\AppData\Local`;
  const profile = "OpenChords.Analysis.1234";

  expect(
    isExpectedWindowsRuntimeRoot(
      String.raw`C:\Users\Alice\AppData\Local\OpenChords\ContainmentRuntime\OpenChords.Analysis.1234`,
      localAppData,
      profile,
    ),
  ).toBe(true);
  expect(
    isExpectedWindowsRuntimeRoot(
      String.raw`C:\Users\Alice\AppData\Local\OpenChords\ContainmentRuntime\other`,
      localAppData,
      profile,
    ),
  ).toBe(false);
  expect(
    isExpectedWindowsRuntimeRoot(
      String.raw`C:\Users\Alice\AppData\Local\OpenChords\..\Secrets\OpenChords.Analysis.1234`,
      localAppData,
      profile,
    ),
  ).toBe(false);
});

it("releases the Windows attribute list at every initialized failure seam", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");
  const firstUpdateFailure = source.slice(
    source.indexOf("if (!UpdateProcThreadAttribute(attributes"),
    source.indexOf("STARTUPINFOEXW startup"),
  );

  expect(firstUpdateFailure).toContain("DeleteProcThreadAttributeList(attributes);");
  expect(firstUpdateFailure).toContain("HeapFree(GetProcessHeap(), 0, attributes);");
});

it("makes Windows AppContainer profile destruction idempotent", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");

  expect(source).toContain("HRESULT_FROM_WIN32(ERROR_NOT_FOUND)");
  expect(source).toContain("HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)");
  expect(source).toContain("remove_runtime_staging_root(profile)");
  expect(source).toContain("reject_reparse_points(root);");
});

it("canonicalizes every staged runtime entry before starting the AppContainer", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");

  expect(source).toContain("const fs::path canonical_root = fs::canonical(root)");
  expect(source).toContain("attributes & FILE_ATTRIBUTE_DIRECTORY");
  expect(source).toContain("fs::canonical(entry.path())");
  expect(source).toContain("canonical_path_is_strict_child");
  expect(source).toContain('throw std::runtime_error("runtime entry escaped root")');
  expect(source.indexOf("reject_reparse_points(runtime_root);")).toBeLessThan(
    source.indexOf("CreateProcessW("),
  );
});

it("supplies the minimal sorted Windows and AppContainer environment", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");
  const entries = [
    "APPDATA=",
    "HOME=",
    "LOCALAPPDATA=",
    "PATH=",
    "SystemRoot=",
    "TEMP=",
    "TMP=",
    "USERPROFILE=",
  ];
  const positions = entries.map((entry) => source.indexOf(`append_variable(L"${entry}`));

  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((left, right) => left - right));
  expect(source).toContain('append_variable(L"LOCALAPPDATA=" + workspace);');
  expect(source).toContain('quote(L"--contained-workspace=" + workspace)');
  expect(source).toContain(
    "environment.data(), runtime_root.c_str(), &startup.StartupInfo, &process",
  );
});

it("keeps the explicit workspace while resolving Windows runtime entries from its current root", () => {
  const frozenEntry = readFileSync("sidecar/open_chords_analysis/frozen_entry.py", "utf8");
  const main = readFileSync("sidecar/open_chords_analysis/__main__.py", "utf8");

  expect(frozenEntry).toContain('sys.argv[1].startswith("--contained-workspace=")');
  expect(frozenEntry).toContain("os.chdir(contained_workspace)");
  expect(frozenEntry).toContain("workspace=contained_workspace");
  expect(frozenEntry).toContain(
    "windows_runtime_is_current_directory=contained_workspace is not None",
  );
  expect(main).toContain("workspace or Path.cwd()");
  expect(main).toContain("os.chdir(workspace)");
  expect(main).toContain("workspace_is_current_directory=windows_runtime_is_current_directory");
  expect(main).toContain(
    "windows_runtime_is_current_directory=windows_runtime_is_current_directory",
  );
});

it("grants both Windows principals only their required runtime access", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");

  expect(source).toContain("current_user_token_information()");
  expect(source).toContain("GetTokenInformation(token, TokenUser");
  expect(source).toContain("protect_empty_runtime_root(runtime_root, sid,");
  expect(source).toContain("grants[0].grfAccessPermissions = FILE_ALL_ACCESS");
  expect(source).toContain(
    "grants[1].grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE",
  );
  expect(source).toContain("FILE_GENERIC_READ | FILE_GENERIC_EXECUTE");
  expect(source).toContain("SUB_CONTAINERS_AND_OBJECTS_INHERIT");
  expect(source).toContain("SET_ACCESS");
  expect(source).toContain("SetEntriesInAclW(2, grants, nullptr, &updated_dacl)");
  expect(source).toContain("PROTECTED_DACL_SECURITY_INFORMATION");
  expect(source).toContain("SetNamedSecurityInfoW");
  expect(source).not.toContain("FILE_GENERIC_WRITE");
  expect(source).not.toContain("recursive_directory_iterator(runtime_root)");
  expect(source.indexOf("runtime_root = create_runtime_staging_root(profile);")).toBeLessThan(
    source.indexOf("protect_empty_runtime_root(runtime_root, sid,"),
  );
  expect(source.indexOf("protect_empty_runtime_root(runtime_root, sid,")).toBeLessThan(
    source.indexOf("write_utf8_stdout(runtime_root.wstring());"),
  );
});

it("temporarily grants only the exact profile SID traversal on shared ancestors", () => {
  const source = readFileSync("native/windows/containment-launcher.cpp", "utf8");

  const ancestorUpdate = source.slice(
    source.indexOf("static void update_shared_ancestor_traverse"),
    source.indexOf("class ScopedProfileLaunchLock"),
  );
  expect(ancestorUpdate).toContain("READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES");
  expect(ancestorUpdate).not.toContain("MAXIMUM_ALLOWED");
  expect(source).toContain("SetKernelObjectSecurity(directory, DACL_SECURITY_INFORMATION,");
  expect(ancestorUpdate).not.toContain("SetNamedSecurityInfoW");
  expect(source).toContain("access.grfAccessPermissions = FILE_TRAVERSE");
  expect(source).toContain("update_shared_ancestor_traverse(paths_[index], sid_, SET_ACCESS)");
  expect(source).toContain("access.grfInheritance = NO_INHERITANCE");
  expect(source).toContain("SetEntriesInAclW(1, &access, current_dacl, &updated_dacl)");
  expect(source).toContain(
    'CreateMutexW(nullptr, FALSE, L"Local\\\\OpenChords.ContainmentRuntimeAcl")',
  );
  expect(source).toContain("ScopedAncestorTraverse ancestor_traverse(runtime_root, sid)");
  expect(source).toContain("ancestor_traverse.remove()");
  expect(source).toContain("REVOKE_ACCESS");
  expect(source).toContain('L"Local\\\\OpenChords.ContainmentRuntime." + profile');
  expect(source).toContain("ScopedProfileLaunchLock profile_lock(profile)");
  expect(source).toContain("runtime_root.parent_path().parent_path().parent_path()");
  expect(source).toContain(
    "runtime_root.parent_path().parent_path().parent_path().parent_path().parent_path()",
  );
  expect(source).toContain("granted_[index - 1] = false");
  expect(source).toContain("revoke_profile_ancestor_traverse(profile, sid)");
  expect(source).toContain("traverse_removed && profile_removed && runtime_removed");
  expect(source).not.toContain("WinBuiltinAnyPackageSid");
});

it("accepts recursive cleanup only for a canonical AppContainer AC root", () => {
  const packagesRoot = String.raw`C:\Users\Alice\AppData\Local\Packages`;

  expect(
    isExpectedWindowsProfileRoot(
      String.raw`C:\Users\Alice\AppData\Local\Packages\OpenChords.Analysis_hash\AC`,
      packagesRoot,
    ),
  ).toBe(true);
  expect(isExpectedWindowsProfileRoot(packagesRoot, packagesRoot)).toBe(false);
  expect(isExpectedWindowsProfileRoot(String.raw`D:\AC`, packagesRoot)).toBe(false);
  expect(isExpectedWindowsProfileRoot(String.raw`\\server\share\profile\AC`, packagesRoot)).toBe(
    false,
  );
  expect(
    isExpectedWindowsProfileRoot(String.raw`C:\Users\Alice\AppData\Local\AC`, packagesRoot),
  ).toBe(false);
  expect(isExpectedWindowsProfileRoot(String.raw`C:\Users\Alice\Documents\AC`, packagesRoot)).toBe(
    false,
  );
  expect(
    isExpectedWindowsProfileRoot(
      String.raw`C:\Users\Alice\AppData\Local\Packages\profile\AC\nested`,
      packagesRoot,
    ),
  ).toBe(false);
  expect(
    isExpectedWindowsProfileRoot(
      String.raw`C:\Users\Alice\AppData\Local\Packages\profile\..\..\Documents\AC`,
      packagesRoot,
    ),
  ).toBe(false);
  expect(isExpectedWindowsProfileRoot("relative\\profile\\AC", packagesRoot)).toBe(false);
});

it("surfaces bounded native containment failure reasons", () => {
  expect(parseNativeContainmentFailure('{"error":"helper_signature_create_failed"}')).toBe(
    "helper_signature_create_failed",
  );
  expect(parseNativeContainmentFailure('{"error":"service_bundle_validation_failed_-67030"}')).toBe(
    "service_bundle_validation_failed_-67030",
  );
  expect(parseNativeContainmentFailure('{"error":"invalid reason"}')).toBeNull();
});

it("surfaces only allowlisted bounded sidecar crash reasons", () => {
  expect(
    parseSidecarProcessFailure(
      "PermissionError: private file name\n[PYI-1:ERROR] Failed to execute script 'pyi_rth_mplconfig' due to unhandled exception!\n",
    ),
  ).toBe("sidecar_bootstrap_pyi_rth_mplconfig_PermissionError");
  expect(
    parseSidecarProcessFailure(
      "PermissionError: private file name\nFailed to execute script 'private_file'\n",
    ),
  ).toBeNull();
  expect(
    parseSidecarProcessFailure(
      "Open Chords Alignment worker failed safely: alignment_session_permission\n",
    ),
  ).toBe("alignment_session_permission");
  expect(
    parseSidecarProcessFailure(
      "Open Chords Alignment worker failed safely: alignment_session_private_path\n",
    ),
  ).toBeNull();
  expect(
    parseSidecarProcessFailure(
      "Open Chords analysis sidecar failed safely: sidecar_protocol_error\n",
    ),
  ).toBe("sidecar_protocol_error");
  expect(
    parseSidecarProcessFailure("Open Chords analysis sidecar failed safely: sidecar_secret_path\n"),
  ).toBeNull();
  expect(
    parseSidecarProcessFailure(
      "Open Chords analysis sidecar failed safely: sidecar_permission_denied\n",
    ),
  ).toBeNull();
  expect(
    parseSidecarProcessFailure(
      "Open Chords analysis sidecar failed safely: sidecar_runtime_permission_denied\n",
    ),
  ).toBeNull();
  expect(
    parseSidecarProcessFailure(
      "Open Chords analysis sidecar failed safely: sidecar_runtime_manifest_permission_denied\n",
    ),
  ).toBe("sidecar_runtime_manifest_permission_denied");
  expect(
    parseSidecarProcessFailure(
      "Open Chords analysis sidecar failed safely: sidecar_session_permission_denied\n",
    ),
  ).toBe("sidecar_session_permission_denied");
});

it("caps sidecar stderr and rejects markers after overflow even when kill does not finish", () => {
  let killRequests = 0;
  const capture = createBoundedSidecarStderrCapture(() => {
    killRequests += 1;
  });
  capture.append(Buffer.alloc(64 * 1024 - 8, 0x78));
  capture.append(
    Buffer.from("overflow\nOpen Chords analysis sidecar failed safely: sidecar_protocol_error\n"),
  );
  capture.append(Buffer.alloc(128 * 1024, 0x79));

  const snapshot = capture.snapshot();
  expect(snapshot.bytes.byteLength).toBe(64 * 1024);
  expect(snapshot.exceeded).toBe(true);
  expect(killRequests).toBe(1);
  expect(parseSidecarProcessFailure(snapshot.bytes.toString("utf8"), snapshot.exceeded)).toBeNull();
});

it("accepts the intentional crash code only when the main-owned probe declares it", () => {
  const status = { code: 73, signal: null };
  expect(containedExitWasAccepted(status, [0])).toBe(false);
  expect(containedExitWasAccepted(status, [73])).toBe(true);
  expect(containedExitWasAccepted({ code: 0, signal: null }, [73])).toBe(false);
  expect(containedExitWasAccepted({ code: null, signal: "SIGKILL" }, [73])).toBe(false);
});

it("does not log raw packaged-proof errors or paths", () => {
  const source = readFileSync("apps/desktop/src/main/index.ts", "utf8");

  expect(source).toContain("packagedProofFailureCode(cause)");
  expect(source).not.toContain("cause.stack");
  expect(source).not.toContain("cause.message");
});

it("refuses to launch when the native broker cannot prove containment", async () => {
  const launcher = createNativeContainmentLauncher(
    brokerThatReturns({ backend: "uncontained" }),
    testPlatform(),
  );

  await expect(launcher.launch(request(), new AbortController().signal)).rejects.toMatchObject({
    code: "launch_failure",
  });
});

it("runs the protocol only after the native broker verifies the expected backend", async () => {
  const launcher = createNativeContainmentLauncher(
    brokerThatReturns(validEvidence()),
    testPlatform(),
  );
  const client = createPromiseSidecarClient(launcher);

  await expect(client.runSession(request())).resolves.toMatchObject({
    artifact: { path: "result.json" },
    jobId: "job-contained",
    requestId: "request-contained",
  });
  await client.dispose();
});

it("does not invoke an uncontained fallback when native setup fails", async () => {
  let brokerCalls = 0;
  const broker: NativeContainmentBroker = {
    async launchAndVerify() {
      brokerCalls += 1;
      throw new SidecarSessionError("launch_failure", "Native setup failed");
    },
  };
  const launcher = createNativeContainmentLauncher(broker, testPlatform());

  await expect(launcher.launch(request(), new AbortController().signal)).rejects.toMatchObject({
    code: "launch_failure",
  });
  expect(brokerCalls).toBe(1);
});

it("rejects Linux evidence when the delegated cgroup was not verified", async () => {
  const launcher = createNativeContainmentLauncher(
    brokerThatReturns({
      backend: "linux-landlock-seccomp",
      cgroupDelegated: false,
      landlockAbi: 3,
      noNewPrivileges: true,
      seccompFilter: true,
    }),
    "linux",
  );

  await expect(launcher.launch(request(), new AbortController().signal)).rejects.toMatchObject({
    code: "launch_failure",
  });
});

function request() {
  return parseSidecarSessionRequest({
    jobId: "job-contained",
    manifestHash: "a".repeat(64),
    nonce: "nonce-contained",
    requestId: "request-contained",
    timeoutMs: 2_000,
  });
}

function testPlatform(): NativeContainmentPlatform {
  if (process.platform === "darwin" || process.platform === "win32") return process.platform;
  return "linux";
}

function validEvidence(): NativeContainmentEvidence {
  if (testPlatform() === "darwin") {
    return {
      appSandbox: true,
      backend: "macos-xpc-app-sandbox",
      helperInheritance: true,
      networkClient: false,
      networkServer: false,
    };
  }
  if (testPlatform() === "win32") {
    return {
      appContainer: true,
      backend: "windows-appcontainer-job",
      breakawayDisabled: true,
      jobObject: true,
      networkCapabilityCount: 0,
    };
  }
  return {
    backend: "linux-landlock-seccomp",
    cgroupDelegated: true,
    landlockAbi: 3,
    noNewPrivileges: true,
    seccompFilter: true,
  };
}

function brokerThatReturns(evidence: NativeContainmentEvidence): NativeContainmentBroker {
  return {
    async launchAndVerify(sessionRequest, signal) {
      const proof = createUncontainedSpawnLauncherForProof({
        args: [resolve(fixtureRoot, "fake-sidecar.mjs")],
        cwd: process.cwd(),
        env: {},
        executablePath: process.execPath,
      });
      return { evidence, process: await proof.launch(sessionRequest, signal) };
    },
  };
}

it("keeps only exact bounded native lifecycle phases from private stderr", () => {
  expect(
    parseNativeLifecyclePhase(
      "private C:\\Users\\person\nNative lifecycle phase: wait_parent\nNative lifecycle phase: drain_started\r\n",
    ),
  ).toBe("drain_started");
  expect(
    parseNativeLifecyclePhase(
      "Native lifecycle phase: private-path\nNative lifecycle phase: cleanup_completed trailing",
    ),
  ).toBe("unknown");
  expect(
    parseNativeLifecyclePhase("Native lifecycle phase: wait_parent\n" + "x".repeat(65536)),
  ).toBe("unknown");
  expect(parseNativeLifecyclePhase("")).toBe("unknown");
});

it("redacts native cleanup probes while preserving the last exact operation", () => {
  expect(
    parseNativeRevokeProbe(
      "private path\nNative destroy revoke probe: ancestor=5 step=security_write\r\n",
    ),
  ).toBe("ancestor=5 step=security_write");
  for (const value of [
    "Native destroy revoke probe: ancestor=6 step=security_write",
    "Native destroy revoke probe: ancestor=1 step=private",
    "Native destroy revoke probe: ancestor=1 step=security_write /private",
    "Native destroy revoke probe: ancestor=1 step=security_write\n" + "x".repeat(65536),
  ]) {
    expect(parseNativeRevokeProbe(value)).toBe("unknown");
  }
});

it("bounds native revoke timing observations and rejects private or injected fields", () => {
  const entry = "ancestor=5 step=security_write elapsed_ms=7776";
  const diagnostic = parseNativeRevokeTimeline(
    `${("Native revoke timing: " + entry + "\r\n").repeat(20)}Native revoke timing: ${entry} /private/file\nNative revoke timing: ancestor=6 step=security_write elapsed_ms=1\nNative revoke timing: ancestor=5 step=security_write elapsed_ms=1234567890`,
  );
  expect(diagnostic.split(";")).toEqual(Array.from({ length: 16 }, () => entry));
  expect(diagnostic).not.toContain("private");
  expect(
    parseNativeRevokeTimeline("Native revoke timing: " + entry + "\n" + "x".repeat(65536)),
  ).toBe("unknown");
  expect(
    parseNativeRevokeTimeline(
      "Native revoke timing: unknown /private\nNative revoke timing: " + entry + ";" + entry,
    ),
  ).toBe("unknown");
});
