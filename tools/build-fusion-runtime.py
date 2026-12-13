"""Stage a relocatable CPU engine. No song data or model weights in this archive."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "sidecar/fusion"
KARA_REV = "36924a823eae724acad1e23abf0957f6dc428316"
WIN = sys.platform == "win32"


def run(*args, **kw):
    subprocess.run(args, check=True, **kw)


def copy_tree(src, dst):
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".git", "*.pdb"))


def build(work, args):
    root = work / "engine"
    python_home = root / "py"
    if args.python_home:
        source = args.python_home.resolve()
    else:
        run("uv", "python", "install", "3.12.9", "--install-dir", work / "managed")
        source = next(p for p in (work / "managed").glob("cpython-3.12.9-*") if p.is_dir())
    copy_tree(source, python_home)
    executable = python_home / ("python.exe" if WIN else "bin/python3.12")
    packages = root / "deps"
    if args.deps:
        copy_tree(args.deps, packages)
    else:
        run("uv", "pip", "install", "--python", executable, "--no-deps", "--target", packages,
            "-r", SRC / "requirements.txt")
    if args.kara:
        kara = args.kara
    else:
        kara = work / "upstream"
        run("git", "clone", "--no-checkout", "https://github.com/hcx-labs/echora-kara.git", kara)
        run("git", "-C", kara, "checkout", "--detach", KARA_REV)
    if subprocess.check_output(["git", "-C", kara, "rev-parse", "HEAD"], text=True).strip() != KARA_REV:
        raise ValueError("Wrong Echora revision")
    copy_tree(kara / "src", root / "kara/src")
    for item in ["README.md", "LICENSE", "NOTICE"]:
        if (kara / item).is_file():
            shutil.copyfile(kara / item, root / "kara" / item)
    package_runtime(root, work)


def package_runtime(root, work):
    executable = root / "py" / ("python.exe" if WIN else "bin/python3.12")
    for item in ["align.py", "entry.py"]:
        shutil.copyfile(SRC / item, root / item)
    shutil.copyfile(SRC.parent / "alignment/session.py", root / "session.py")
    # Resolve imports from the staged tree, independent of the build machine.
    probe = """
import sys
from pathlib import Path
root = Path(__file__).resolve().parent
sys.path[:0] = [str(root / 'deps'), str(root / 'kara/src')]
import torch, fasttext, demucs, espeakng_loader, soundfile, scipy.signal
from transformers import Wav2Vec2BertForCTC
from demucs.apply import apply_model
import importlib.util
assert importlib.util.find_spec('echora_kara')
assert espeakng_loader.load_library() is not None
assert torch.ones(3).sum().item() == 3
"""
    smoke = root / "probe.py"
    smoke.write_text(probe)
    run(executable, "-IBu", smoke, cwd=work)
    smoke.unlink()
    if WIN:
        # Exercise the same AppContainer, Python entry point and private paths as playback.
        worker = root / "entry.py"
        setup = worker.read_text().split('if __name__ == "__main__":')[0]
        worker.write_text(setup + """
with tempfile.TemporaryFile() as fp:
    fp.write(b"ok")
assert tempfile.gettempdir() == str(Path.cwd() / "tmp")
""" + probe)
        try:
            run("node", ROOT / "tools/probe-fusion-windows.mjs", root)
        finally:
            shutil.copyfile(SRC / "entry.py", worker)
    dest = ROOT / "dist/fusion"
    dest.mkdir(parents=True, exist_ok=True)
    if not WIN:
        run(sys.executable, ROOT / "tools/sign-macos-analysis-runtime.py",
            "--runtime-root", root, "--helper", "py/bin/python3.12")
    files = {}
    total = 0
    for path in sorted(root.rglob("*")):
        if path.is_file() and path != root / "runtime-info.json":
            total += path.stat().st_size
            with path.open("rb") as stream:
                files[path.relative_to(root).as_posix()] = hashlib.file_digest(stream, "sha256").hexdigest()
    manifest = json.dumps(files, ensure_ascii=True).encode("utf-8")
    (root / "runtime-info.json").write_bytes(manifest)
    sha = hashlib.sha256(manifest).hexdigest()
    info = dict(platform=sys.platform, arch="x64" if WIN else "arm64", sha=sha,
                bytes=total, worker=files["align.py"])
    tar = dest / "engine.tgz"
    if WIN:
        with tarfile.open(tar, "w:gz", compresslevel=2, dereference=True) as archive:
            for folder in sorted(root.iterdir()):
                archive.add(folder, arcname=folder.name)
        with tar.open("rb") as stream:
            info["archive"] = hashlib.file_digest(stream, "sha256").hexdigest()
    else:
        runtime = ROOT / "dist/fusion-runtime/open-chords-fusion"
        if runtime.exists():
            shutil.rmtree(runtime)
        runtime.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(root, runtime)
        tar.unlink(missing_ok=True)
    (dest / "manifest.json").write_text(json.dumps(info))
    print(info)


if __name__ == "__main__":
    if (sys.platform, platform.machine().lower()) not in [("win32", "amd64"), ("darwin", "arm64")]:
        sys.exit("Requires macOS arm64 or Windows x64")
    parser = argparse.ArgumentParser()
    for name in ("--python-home", "--deps", "--kara"):
        parser.add_argument(name, type=Path)
    with tempfile.TemporaryDirectory() as tmp:
        build(Path(tmp), parser.parse_args())
