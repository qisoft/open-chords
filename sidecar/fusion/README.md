# Optional local karaoke engine

On Apple Silicon Macs and Windows x64, choose Download in the Library or open Settings → Karaoke models. The desktop build includes a private CPU runtime. No system Python, Git or shell setup is required. The model files are optional and downloaded separately after the user opts in. A clean install transfers 3.83 GB and occupies about 5.11 GB on Apple Silicon. Windows also needs temporary space for an isolated copy during processing.

Pause and resume are available during transfer. Offline mode pauses the download. Cancel discards staging. Updates and repairs reuse verified files from the installed pack or the legacy Apple Silicon directory in `~/.local/share/open-chords/karaoke-v1`. Installation verifies SHA-256 digests before activating the new directory in `fusion-pack` under Electron user data. Removing the managed pack preserves song projects, cached timings and any legacy installation.

## Distribution and builds

The [Echora Kara code](https://github.com/hcx-labs/echora-kara) is AGPL-3.0. The separately downloaded [Echora Kara weights](https://huggingface.co/hcxlabs/echora-kara-300m) from HCX Labs are [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/), for noncommercial use only. Other components include [W2V-BERT Music Lyrics](https://huggingface.co/mrfakename/w2v-bert-2.0-music-lyrics-ctc), [Demucs](https://github.com/facebookresearch/demucs), fastText language identification, CMUdict and eSpeak NG. Review each component's distribution terms before shipping a build.

Build the native containment helper first. With Python 3.13, uv, Node 24 and Git available, run `python tools/build-fusion-runtime.py` before `pnpm make` on each target platform. CI does this automatically. The Windows build probes the staged interpreter and imports in AppContainer. Runtime revisions and the pinned model catalog in `apps/desktop/src/main/fusion-assets.ts` drive updates. Bump the timing cache version in `karaoke-timing.ts` when changing the algorithm.

## Operation

Opening a playable song with line-timed English or Russian lyrics requests background alignment. The renderer supplies only project and selection identifiers. The main process stages verified mono PCM for the selected range and token rows in a private temporary directory. Inference uses the shared CPU queue and runs without network access under a macOS sandbox profile or a Windows AppContainer. The worker runs Demucs once and aligns both tracks with both encoders. Dynamic programming in packages/domain chooses an ordered path across the four tracks.

Only numeric timestamps are cached under the application's user data directory in `karaoke-timing`. The cache key includes the audio fingerprint, crop, sample rate, token rows, language, original line times and engine version. The editor, export and undo history use the project document. Playback prefers user-authored timing to the derived overlay.

The optional engine accepts up to ten minutes, 1,000 fully timed nonempty lines and 16,000 tokens, with an additional CTC memory limit. Unsupported inputs or a missing engine retain the existing timing options. If the alignment cannot produce a complete path, the player offers a retry. The comparison algorithm does not fabricate the missing words of an incomplete transcript.
