#!/bin/bash
# Optional personal-use engine. Run explicitly, independently of packaging.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
[[ "$(uname -sm)" == "Darwin arm64" ]] || { echo "Apple Silicon required" >&2; exit 1; }
root="$HOME/.local/share/open-chords/karaoke-v1"
if [[ -e "$root" ]]; then echo "Engine directory already exists: $root" >&2; exit 1; fi
mkdir -p "$(dirname "$root")"
mkdir "$root"
uv venv --python 3.12 "$root/v"
uv pip install --python "$root/v/bin/python" --no-deps -r requirements.txt
git clone --no-checkout https://github.com/hcx-labs/echora-kara.git "$root/kara"
git -C "$root/kara" checkout --detach 36924a823eae724acad1e23abf0957f6dc428316
download() {
  local url="$1" file="$2"
  mkdir -p "$root/$(dirname "$file")"
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 "$url" -o "$root/$file"
}
model() {
  local repository="$1" revision="$2"
  shift 2
  for file in README.md config.json model.safetensors tokenizer_config.json vocab.json "$@"; do
    download "https://huggingface.co/$repository/resolve/$revision/$file" "${repository%%/*}/$file"
  done
}
model hcxlabs/echora-kara-300m cc20890f098cb4f289eabf4c9124635828dfd421 added_tokens.json processor_config.json
model mrfakename/w2v-bert-2.0-music-lyrics-ctc 1be91455793f86de803ac0707303a0998e423ce1 preprocessor_config.json special_tokens_map.json
download https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th 955717e8-8726e21a.th
download https://dl.fbaipublicfiles.com/fasttext/supervised-models/lid.176.ftz lid.176.ftz
download https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/corpora/cmudict.zip nltk_data/corpora/cmudict.zip
manifest="$PWD/assets.sha256"
(cd "$root" && shasum -a 256 -c "$manifest")
# Only make the engine discoverable when all assets have been verified.
cp align.py "$root/align.py"
