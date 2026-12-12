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
    shutil.copyfile(SRC / "align.py", root / "align.py")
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
        worker = root / "align.py"
        worker.write_text(probe)
        try:
            run("node", ROOT / "tools/probe-fusion-windows.mjs", root)
        finally:
            shutil.copyfile(SRC / "align.py", worker)
    dest = ROOT / "dist/fusion"
    dest.mkdir(parents=True, exist_ok=True)
    total = sum(p.stat().st_size for p in root.rglob("*") if p.is_file())
    tar = dest / "engine.tgz"
    with tarfile.open(tar, "w:gz", compresslevel=2, dereference=True) as archive:
        for folder in sorted(root.iterdir()):
            archive.add(folder, arcname=folder.name)
    with tar.open("rb") as stream:
        sha = hashlib.file_digest(stream, "sha256").hexdigest()
    revision = hashlib.sha256(Path(__file__).read_bytes() + (SRC / "requirements.txt").read_bytes()).hexdigest()
    info = dict(revision=revision, platform=sys.platform, arch="x64" if WIN else "arm64", sha=sha,
                bytes=total, worker=hashlib.sha256((root / "align.py").read_bytes()).hexdigest())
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
