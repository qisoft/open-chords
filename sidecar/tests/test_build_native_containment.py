import json
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


def destroy_timeout_phase(stderr: bytes | str | None) -> str:
    if isinstance(stderr, bytes):
        stderr = stderr.decode("utf-8", errors="replace")
    if not isinstance(stderr, str):
        return "unknown"
    allowed = {"lock", "derive", "revoke", "delete_profile", "remove_runtime", "complete"}
    phases = [line.removeprefix("Native destroy phase: ")
              for line in stderr[-4096:].splitlines()
              if line.startswith("Native destroy phase: ")]
    return next((phase for phase in reversed(phases) if phase in allowed), "unknown")


def destroy_timeout_revoke_probe(stderr: bytes | str | None) -> str:
    if isinstance(stderr, bytes):
        stderr = stderr.decode("utf-8", errors="replace")
    if not isinstance(stderr, str):
        return "unknown"
    pattern = re.compile(
        r"Native destroy revoke probe: ancestor=([0-5]) step="
        r"(runtime_root|ancestor_attributes|canonical|path_attributes|mutex_create|mutex_wait|"
        r"security_read|acl_build|security_write|release|complete)")
    for line in reversed(stderr[-4096:].splitlines()):
        match = pattern.fullmatch(line)
        if match:
            return f"ancestor={match[1]} step={match[2]}"
    return "unknown"


def destroy_timeout_revoke_timing(stderr: bytes | str | None) -> str:
    if isinstance(stderr, bytes):
        stderr = stderr.decode("utf-8", errors="replace")
    if not isinstance(stderr, str):
        return "unknown"
    pattern = re.compile(
        r"Native revoke timing: ancestor=([0-5]) step="
        r"(runtime_root|ancestor_attributes|canonical|path_attributes|mutex_create|mutex_wait|"
        r"security_read|acl_build|security_write|release|complete) elapsed_ms=([0-9]{1,9})")
    entries = []
    for line in stderr[-65536:].splitlines():
        match = pattern.fullmatch(line)
        if match:
            entries.append(f"ancestor={match[1]} step={match[2]} elapsed_ms={match[3]}")
    return ";".join(entries[-16:]) if entries else "unknown"


class NativeDestroyDiagnosticsTests(unittest.TestCase):
    def test_retains_last_allowlisted_phase_without_private_text(self) -> None:
        self.assertEqual(destroy_timeout_phase(
            b"Native destroy phase: lock\nNative destroy phase: delete_profile\n/private/profile"),
            "delete_profile")
        self.assertEqual(destroy_timeout_phase("Native destroy phase: lock /private/token"), "unknown")
        self.assertEqual(destroy_timeout_phase("Native destroy phase: /private/profile"), "unknown")
        self.assertEqual(destroy_timeout_phase(None), "unknown")

    def test_retains_bounded_revoke_timing_without_private_text(self) -> None:
        line = "Native revoke timing: ancestor=5 step=security_write elapsed_ms=1234"
        self.assertEqual(destroy_timeout_revoke_timing((line + "\n") * 20).count("ancestor="), 16)
        self.assertEqual(destroy_timeout_revoke_timing(line.encode()),
                         "ancestor=5 step=security_write elapsed_ms=1234")
        for value in (None, line + " /private/profile", line.replace("ancestor=5", "ancestor=6"),
                      line.replace("1234", "1234567890"), line.replace("security_write", "private"),
                      line + "\n" + "x" * 65536):
            self.assertEqual(destroy_timeout_revoke_timing(value), "unknown")

    def test_retains_only_exact_bounded_revoke_probe_fields(self) -> None:
        self.assertEqual(destroy_timeout_revoke_probe(
            b"Native destroy revoke probe: ancestor=1 step=canonical\n"
            b"Native destroy revoke probe: ancestor=2 step=security_write\n/private/path"),
            "ancestor=2 step=security_write")
        for value in (None, "Native destroy revoke probe: ancestor=6 step=canonical",
                      "Native destroy revoke probe: ancestor=1 step=private/path",
                      "Native destroy revoke probe: ancestor=1 step=canonical /private/path",
                      "Native destroy revoke probe: ancestor=1 step=canonical\n" + "x" * 4096):
            self.assertEqual(destroy_timeout_revoke_probe(value), "unknown")


@unittest.skipUnless(sys.platform == "darwin", "macOS native broker build")
class NativeContainmentBuildTests(unittest.TestCase):
    def test_builds_signed_xpc_service_without_network_entitlements(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-containment-test-") as temporary:
            output = Path(temporary) / "containment"
            subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "tools/build-native-containment.py"),
                    "--output-root",
                    str(output),
                ],
                check=True,
                cwd=ROOT,
            )
            service = output / "OpenChordsAnalysisService.xpc"
            subprocess.run(["codesign", "--verify", "--strict", str(service)], check=True)
            entitlements = plistlib.loads(
                subprocess.run(
                    ["codesign", "-d", "--entitlements", ":-", str(service)],
                    check=True,
                    stdout=subprocess.PIPE,
                ).stdout
            )
            self.assertIs(entitlements["com.apple.security.app-sandbox"], True)
            self.assertNotIn("com.apple.security.network.client", entitlements)
            self.assertNotIn("com.apple.security.network.server", entitlements)
            manifest = json.loads((output / "containment-manifest.json").read_text("utf-8"))
            self.assertEqual(manifest["backend"], "macos-xpc-app-sandbox")
            self.assertGreaterEqual(len(manifest["files"]), 3)

    def test_signs_spawned_runtime_helpers_for_sandbox_inheritance(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-runtime-sign-test-") as temporary:
            runtime = Path(temporary) / "runtime"
            (runtime / "tools").mkdir(parents=True)
            for relative in ("open-chords-analysis", "tools/ffmpeg", "tools/ffprobe"):
                shutil.copyfile("/bin/echo", runtime / relative)
                (runtime / relative).chmod(0o755)
            subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "tools/sign-macos-analysis-runtime.py"),
                    "--runtime-root",
                    str(runtime),
                ],
                check=True,
                cwd=ROOT,
            )
            for relative in ("open-chords-analysis", "tools/ffmpeg", "tools/ffprobe"):
                helper = runtime / relative
                subprocess.run(["codesign", "--verify", "--strict", str(helper)], check=True)
                entitlements = plistlib.loads(
                    subprocess.run(
                        ["codesign", "-d", "--entitlements", ":-", str(helper)],
                        check=True,
                        stdout=subprocess.PIPE,
                    ).stdout
                )
                self.assertIs(entitlements["com.apple.security.app-sandbox"], True)
                self.assertIs(entitlements["com.apple.security.inherit"], True)
                self.assertNotIn("com.apple.security.network.client", entitlements)


@unittest.skipUnless(sys.platform == "win32", "Windows native broker build")
class WindowsNativeContainmentBuildTests(unittest.TestCase):
    def test_builds_appcontainer_job_launcher(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-containment-test-") as temporary:
            output = Path(temporary) / "containment"
            subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "tools/build-native-containment.py"),
                    "--output-root",
                    str(output),
                ],
                check=True,
                cwd=ROOT,
            )
            executable = output / "open-chords-containment-launcher.exe"
            self.assertEqual(executable.read_bytes()[:2], b"MZ")
            manifest = json.loads((output / "containment-manifest.json").read_text("utf-8"))
            self.assertEqual(manifest["backend"], "windows-appcontainer-job")
            # Launch the real compiled helper with no toolchain PATH or inherited variables.
            profile = f"OpenChords.Analysis.{uuid.uuid4()}"
            try:
                prepared = subprocess.run([str(executable), f"--prepare={profile}"],
                    env={}, check=True, capture_output=True, text=True, timeout=30)
                self.assertEqual(len(prepared.stdout.strip().splitlines()), 3)
            finally:
                try:
                    destroyed = subprocess.run([str(executable), f"--destroy={profile}"],
                        env={}, check=True, capture_output=True, timeout=30)
                except subprocess.TimeoutExpired as error:
                    raise AssertionError(
                        f"Native destroy timed out: phase={destroy_timeout_phase(error.stderr)} "
                        f"revoke_probe={destroy_timeout_revoke_probe(error.stderr)} "
                        f"revoke_timing={destroy_timeout_revoke_timing(error.stderr)}"
                    ) from None
            # Prepare creates the runtime root. Only launch grants ancestor traversal.
            self.assertNotIn(b"step=security_write", destroyed.stderr)



@unittest.skipUnless(sys.platform.startswith("linux"), "Linux native broker build")
class LinuxNativeContainmentBuildTests(unittest.TestCase):
    def test_builds_landlock_seccomp_launcher(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-containment-test-") as temporary:
            output = Path(temporary) / "containment"
            subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "tools/build-native-containment.py"),
                    "--output-root",
                    str(output),
                ],
                check=True,
                cwd=ROOT,
            )
            executable = output / "open-chords-containment-launcher"
            self.assertEqual(executable.read_bytes()[:4], b"\x7fELF")
            manifest = json.loads((output / "containment-manifest.json").read_text("utf-8"))
            self.assertEqual(manifest["backend"], "linux-landlock-seccomp")


if __name__ == "__main__":
    unittest.main()
