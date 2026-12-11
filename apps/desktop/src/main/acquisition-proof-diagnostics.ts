import { AcquisitionBrokerError } from "./acquisition-broker.ts";
import { AcquisitionSessionError } from "./acquisition-session.ts";
import { packagedWorkspaceFailureCode } from "./packaged-sidecar-proof-workspace.ts";
import { SidecarSessionError } from "./sidecar-protocol.ts";

const ALLOWED_CODES = new Set([
  "protocol_violation",
  "cancelled",
  "deadline",
  "worker_failed",
  "cleanup_failure",
  "provider_unavailable",
  "bot_check",
  "consent_required",
  "unsupported_delivery",
  "endpoint_denied",
  "network_unavailable",
  "dns_denied",
  "budget_exceeded",
  "launch_failure",
  "process_failure",
  "unexpected_eof",
  "cleanup_failed",
  "setup_prepare_failed",
  "setup_response_failed",
  "setup_validation_failed",
  "setup_workspace_failed",
  "ENOENT",
  "EACCES",
  "EPERM",
  "EPIPE",
  "ABORT_ERR",
  "EINVAL",
  "E2BIG",
  "ENOMEM",
]);

/** Emit only fixed failure categories; error messages, paths and provider data remain private. */
export function acquisitionProofFailureCode(cause: unknown): string {
  if (
    cause instanceof AcquisitionSessionError ||
    cause instanceof AcquisitionBrokerError ||
    cause instanceof SidecarSessionError
  )
    return ALLOWED_CODES.has(cause.code) ? cause.code : "unknown";
  const workspace = packagedWorkspaceFailureCode(cause);
  if (workspace !== undefined && ALLOWED_CODES.has(workspace)) return workspace;
  if (cause instanceof Error && cause.message === "acquisition_runtime_unavailable")
    return "runtime_unavailable";
  if (cause instanceof Error) {
    const code: unknown = Object.getOwnPropertyDescriptor(cause, "code")?.value;
    if (typeof code === "string" && ALLOWED_CODES.has(code)) return code;
  }
  return "unknown";
}

/** Inspect only bounded internal cause chains and print allowlisted categories. */
export function acquisitionProofFailureChain(cause: unknown, depth = 0): string {
  if (depth >= 4) return "truncated";
  if (cause !== null && typeof cause === "object" && !(cause instanceof Error)) {
    const exitCode: unknown = Object.getOwnPropertyDescriptor(cause, "exitCode")?.value;
    if (typeof exitCode === "number" && Number.isSafeInteger(exitCode)) return `exit_${exitCode}`;
    const spawnCode: unknown = Object.getOwnPropertyDescriptor(cause, "code")?.value;
    if (typeof spawnCode === "string" && ALLOWED_CODES.has(spawnCode)) return spawnCode;
  }
  let code = acquisitionProofFailureCode(cause);
  if (
    cause instanceof SidecarSessionError &&
    cause.remoteCode &&
    (/^containment_attestation_timeout(?:_(?:profile_lock|runtime_tree|ancestor_access|process_setup|create_process|verify_process))?$/u.test(
      cause.remoteCode,
    ) ||
      /^sidecar_bootstrap_(?:python_library|(?:entry|pyi_rth_(?:inspect|pkgutil|multiprocessing|_tkinter|mplconfig|setuptools))_(?:unknown|PermissionError|FileNotFoundError|ImportError|ModuleNotFoundError|OSError|RuntimeError|ValueError))$/u.test(
        cause.remoteCode,
      ) ||
      /^containment_setup_failed_(?:update_shared_ancestor_traverse|revoke_shared_ancestor_traverse|create_contained_process|verify_process_domain|resume_contained_process|profile_launch_lock|runtime_staging_acl_lock|handle_allowlist|protocol_handle_inheritance|job_allowlist|child_process_policy|security_capabilities|create_job|job_limits|path_escaped_profile|reparse_root|reparse_entry)(?:-[0-9]{1,10})?$/u.test(
        cause.remoteCode,
      ))
  )
    code += ":" + cause.remoteCode;
  if (cause instanceof AggregateError) {
    return `${code}[${cause.errors
      .slice(0, 4)
      .map((error: unknown) => acquisitionProofFailureChain(error, depth + 1))
      .join(",")}]`;
  }
  if (cause instanceof Error) {
    const nested: unknown = Object.getOwnPropertyDescriptor(cause, "cause")?.value;
    if (nested !== undefined) return `${code}[${acquisitionProofFailureChain(nested, depth + 1)}]`;
  }
  return code;
}
