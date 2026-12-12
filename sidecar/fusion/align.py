"""Offline inference for the optional, locally installed karaoke engine."""
import hashlib
import json
import os
from pathlib import Path
import sys
import unicodedata

ROOT = Path(__file__).resolve().parent
WORK = Path.cwd()
sys.path.insert(0, str(ROOT / "kara/src"))
sys.path.insert(0, str(ROOT / "deps"))
import espeakng_loader
if os.name == "nt":
    # AppContainer supplies a private UTF-16 workspace path.
    os.chdir(sys.argv[1])
    WORK = Path.cwd()
    os.environ["OMP_NUM_THREADS"] = "4"
    os.environ["OPENBLAS_NUM_THREADS"] = "2"
    espeakng_loader.make_library_available()
os.environ.update(
    NLTK_DATA=str(ROOT / "nltk_data"),
    HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
    ECHORA_KARA_LID_MODEL=str(ROOT / "lid.176.ftz"),
    PHONEMIZER_ESPEAK_LIBRARY=espeakng_loader.get_library_path(),
    ESPEAK_DATA_PATH=espeakng_loader.get_data_path(),
    NUMBA_CACHE_DIR=str(WORK / "numba"),
)

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly
import torch

torch.set_num_threads(4)


def separate(mix):
    from demucs.states import load_model
    from demucs.apply import apply_model

    path = ROOT / "955717e8-8726e21a.th"
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != "8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4":
            raise ValueError("Invalid Demucs checkpoint")
    model = load_model(path).eval()
    x = torch.from_numpy(resample_poly(mix, 441, 160)).repeat(2, 1)
    std = x.std().clamp(min=1e-6)
    with torch.inference_mode():
        out = apply_model(model, ((x - x.mean()) / std)[None], shifts=0, overlap=.25)
        voice = out[0, model.sources.index("vocals")].mean(0) * std
    return resample_poly(voice.numpy(), 160, 441)[:len(mix)]


def decode(logits, rows, vocabulary):
    # CTC Viterbi. Keep occurrences separate even for adjacent repeated words.
    seq, indices = [1], []
    for row in rows:
        positions = []
        for word in row:
            norm = unicodedata.normalize("NFKC", word.lower().replace("’", "'"))
            chars = [vocabulary[c] for c in norm if c in vocabulary]
            positions.append(len(seq) if chars else None)
            if chars:
                seq.extend(chars + [1])
        indices.append(positions)
    targets = np.zeros(len(seq) * 2 + 1, dtype=int)
    targets[1::2] = seq
    if len(logits) * len(targets) > 160_000_000:
        raise ValueError("Alignment grid exceeds memory limit")
    skip = np.r_[False, False, (targets[2:] != 0) & (targets[2:] != targets[:-2])]
    trace = np.zeros((len(logits), len(targets)), dtype=np.uint8)
    scores = np.full(len(targets), -np.inf, dtype=np.float32)
    scores[0] = 0
    opts = np.full((3, len(targets)), -np.inf, dtype=np.float32)
    for i, frame in enumerate(logits):
        opts[0] = scores
        opts[1, 1:] = scores[:-1]
        opts[2, 2:] = scores[:-2]
        opts[2, ~skip] = -np.inf
        trace[i] = opts.argmax(0)
        scores = opts.max(0) + frame[targets]
    j = len(targets) - 1 - int(scores[-2] > scores[-1])
    if not np.isfinite(scores[j]):
        raise ValueError("No complete acoustic path")
    starts = {}
    for i in reversed(range(len(logits))):
        if j % 2:
            starts[j // 2] = i * .02
        j -= int(trace[i, j])
    return [[starts.get(idx) for idx in row] for row in indices]


def music(rows, tracks):
    from transformers import Wav2Vec2BertForCTC, Wav2Vec2BertProcessor

    path = ROOT / "mrfakename"
    processor = Wav2Vec2BertProcessor.from_pretrained(path, local_files_only=True)
    model = Wav2Vec2BertForCTC.from_pretrained(path, local_files_only=True).eval()
    vocab = json.loads((path / "vocab.json").read_text())
    results = []
    for audio in tracks:
        chunks = []
        for i in range(0, len(audio), 26 * 16000):
            left = max(0, i - 2 * 16000)
            part = audio[left:i + 28 * 16000]
            with torch.inference_mode():
                inputs = processor(part, sampling_rate=16000, return_tensors="pt")
                scores = model(**inputs).logits[0].log_softmax(-1).cpu().numpy()
            b = (i - left) // 320
            chunks.append(scores[b:b + 1300])
        results.append(decode(np.vstack(chunks), rows, vocab))
    return results


def echora(rows, language, folder):
    from echora_kara.inference.cli import main

    root = WORK / folder
    (root / "i.txt").write_text("".join(" ".join(row) + "\n" for row in rows))
    sys.argv = ["align", "--path_io", str(root), "--input_audio", str(root / "song.wav"),
                "--input_text", "i.txt", "--model", "yohane", "--hf_model_path", str(ROOT / "hcxlabs"),
                "--label_rules", "v3-sung", "--lang", language, "--head_correct", "0",
                "--tail_correct", "0", "--timing_offset_ms", "0", "--min_token_ms", "100",
                "--min_letter_ms", "40", "--duration_pace_ratio", "0.9", "--vocal_activity_weight", "2.0",
                "--exact_frame_clock", "--blank_free_tokens", "--background_decoding", "--inline_backing"]
    main()
    lines = json.loads((root / "o.alignment.json").read_text())["alignment"]["lines"]
    result = [[None] * len(row) for row in rows]
    for line in lines:
        idx = line["source_index"]
        row = rows[idx]
        # Echora can split a word into syllables. Reject a mismatched line
        # rather than allowing a dropped token to shift the rest of the song.
        tokens = iter(line["tokens"])
        starts = []
        for word in row:
            part = ""
            while len(part) < len(word):
                token = next(tokens, None)
                if token is None:
                    break
                if not part:
                    starts.append(token["start_ms"] / 1000)
                part += token["text"]
            if part != word:
                break
        else:
            if next(tokens, None) is None:
                result[idx] = starts
    return result


def run():
    request = json.loads((WORK / "request.json").read_text())
    rows = request["rows"]
    mix, rate = sf.read(WORK / "audio.wav", dtype="float32")
    if mix.ndim != 1 or len(mix) > rate * 600:
        raise ValueError("Invalid staged recording")
    # Keep a lightweight 12 kHz stream for the same attack prior as the player.
    resample_poly(mix, 12000, rate).astype("<f4").tofile(WORK / "prior.bin")
    mix = resample_poly(mix, 16000, rate)
    tracks = []
    for name in ("mix", "voice"):
        print("stage:" + name, flush=True)
        folder = WORK / name
        folder.mkdir()
        sf.write(folder / "song.wav", mix if name == "mix" else separate(tracks[0]), 16000)
        tracks.append(sf.read(folder / "song.wav", dtype="float32")[0])
    print("stage:music", flush=True)
    w, vw = music(rows, tracks)
    print("stage:echora", flush=True)
    k = echora(rows, request["language"], "mix")
    vk = echora(rows, request["language"], "voice")
    (WORK / "result.json").write_text(json.dumps(dict(w=w, k=k, vw=vw, vk=vk), allow_nan=False))


if __name__ == "__main__":
    run()
