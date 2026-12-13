#!/usr/bin/env bash
# Keep Electron and the window server inside Linux. No host paths or display sockets are mounted.
set -euo pipefail
cd "$(dirname "$0")/.."
export COPYFILE_DISABLE=1
tar_options=()
if [[ "$(uname -s)" == Darwin ]]; then tar_options+=(--no-xattrs); fi
image=$(tar "${tar_options[@]}" -cf - tools/renderer-test.Dockerfile package.json pnpm-lock.yaml \
  pnpm-workspace.yaml patches packages/*/package.json |
  docker build --quiet --file tools/renderer-test.Dockerfile -)
tar "${tar_options[@]}" -cf - apps packages tests tools sidecar/acquisition/entry.py sidecar/open_chords_analysis/canonical_decode.py playwright.config.ts tsconfig*.json vite.*.ts |
  docker run --rm --network none --cpus=2 --memory=3g --shm-size=512m -e ELECTRON_DISABLE_SANDBOX=1 -i "$image" \
    sh -ec 'tar xf -; pnpm build:test; xvfb-run -a node_modules/.bin/playwright test tests/renderer "$@"' sh "$@"
