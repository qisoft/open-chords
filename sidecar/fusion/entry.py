"""Fixed AppContainer / XPC entry. Start the session before loading ML libraries."""
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
if os.name == "nt":
    os.chdir(sys.argv[1])
# Windows AppContainer rewrites TMP and TEMP using LOCALAPPDATA at startup.
# Pin tempfile itself before any dependency caches the unusable rewritten path.
temporary = Path.cwd() / "tmp"
temporary.mkdir(exist_ok=True)
for key in ("TMPDIR", "TMP", "TEMP"):
    os.environ[key] = str(temporary)
tempfile.tempdir = str(temporary)
os.environ.update(OMP_NUM_THREADS="4", OPENBLAS_NUM_THREADS="2")
sys.path[:0] = [str(ROOT), str(ROOT / "deps"), str(ROOT / "kara/src")]


def execute(cancelled, progress):
    from align import run
    return run(cancelled, progress)


if __name__ == "__main__":
    from session import serve
    # Reserve stdout exclusively for bounded session frames.
    sys.stdout = sys.stderr
    serve(execute, ROOT / "runtime-info.json")
