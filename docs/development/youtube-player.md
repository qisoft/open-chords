# YouTube Source metadata and playback

The primary renderer invokes `window.openChords.youtube.perform` through one named, correlated capability. Only the registered primary renderer generation can use it. `refresh` canonicalizes a single public video URL and explicitly requests bounded oEmbed metadata. Construction, status reads and reopening the application never refresh metadata. Offline Mode aborts pending network work and prevents new requests.

The active Project Library owns pre-acquisition YouTube Sources and immutable metadata observations in `youtube-sources.json`. Its Source lookups merge these observations with existing Project-owned Source records and preserve established Source IDs. Refresh does not create a Project, alter a Project Head, rename a Project or rewrite a Source Snapshot. The catalog moves with the Library. Publication uses a synced temporary file and atomic rename; cancellation is checked before publication. Invalid metadata catalogs are retained in Library quarantine with a recovery report, while existing Projects remain accessible. Provider HTML is discarded. Thumbnail URLs are restricted to the same video's YouTube image host and are not loaded by the primary renderer.

## Player isolation

The player is a separate sandboxed BrowserWindow in a memory-only, cache-disabled Session. It has no preload, desktop IPC, Node, Project or local-media protocol. Its only local resources are a bundled static adapter and HTML at `open-chords-player://player`. The primary renderer's CSP, navigation policy and request policy remain unchanged.

The player window uses `no-user-gesture-required` because an explicit Play action is relayed from the separate primary window. The primary window retains `document-user-activation-required`. The adapter keeps `autoplay: 0`, so opening the player does not request playback. Browser policy relaxation grants no additional IPC, filesystem, network or process capability; provider autoplay-denial errors remain handled.

Main accepts only bounded playback actions and reads schema-validated playback state. Each opened player receives a fresh main-owned session ID; commands for an old session fail. Closing the primary renderer, cancellation or enabling Offline Mode destroys the player, blocks its requests, closes network connections and clears session storage. Open/command response timeouts terminate an unresponsive adapter. A slow status read reports an error without closing the window; only one underlying read remains pending until it settles. Permissions, downloads, new windows, webviews and top-level navigation are denied.

The controls dialog and the separate native player window have distinct lifetimes. **Close controls** leaves the visible player and its native YouTube controls available, including while the user returns to a Project. **Close player**, closing the native window, cancellation, application closure and Offline Mode stop playback. The dialog states this distinction explicitly; it does not leave a hidden player behind.

The player session allows HTTPS requests to YouTube, its video/image delivery domains, and the specific Google asset/advertising hosts used by the embedded player. It cannot fetch arbitrary hosts, loopback, files or the privileged application protocol. Outgoing account credentials are removed; no browser cookies are imported. The visible YouTube iframe retains its native controls and branding.

YouTube's [desktop client identity requirement](https://developers.google.com/youtube/terms/required-minimum-functionality#api-client-identity-and-credentials) permits an explicit Referer using the installed app identifier. The player sends `https://io.github.qisoft.open-chords/`; its iframe `origin` remains the actual custom origin. No loopback server or proxy is introduced. Actual installed-artifact playback must verify this identity path before it is treated as supported.

## Verification

- `tests/youtube-source.test.ts` and `tests/project-library.test.ts`: canonical identity, bounded explicit observations, cancellation, Offline Mode, durable Source reuse and preserved Project/Snapshot contents.
- `tests/youtube-desktop.test.ts`: named gateway validation and rejection of remote senders.
- `tests/renderer/youtube.spec.ts`: production UI/preload/main/player path, playback actions, stale session rejection, remote isolation and normalized provider errors. Only external provider responses are replaced.
- `tests/packaged/youtube.spec.ts`: the same commands, error 153, non-embeddable response, autoplay denial, network failure and Offline Mode in the extracted release ZIP on macOS/Windows. Deterministic fixtures are not live playback evidence.
- `OPEN_CHORDS_LIVE_YOUTUBE=1 pnpm exec playwright test tests/packaged/youtube.spec.ts`: separately verifies actual media-time advancement and observed Referer in the installed artifact. It emits an observation artifact and fails if playback cannot be established. Live-provider availability is never inferred from metadata or initialization.

Pull-request CI runs deterministic installed tests. An explicit `workflow_dispatch` run also executes the live installed observation on both native profiles and fails if that observation fails. Live evidence remains required for this frontier's installed acceptance; it is not required on every pull-request runner. A provider outage is a failed observation, not proof that playback works on that platform.

The main window accepts a YouTube video URL through **Open song**. The acquisition worker imports the recording into the project library. The editor uses the local analysis pipeline for chords and checks video captions and LRCLIB for lyrics. Imported songs can be reopened from the library. The isolated playback observations below cover the separate player API.

## Recorded observation

The [2026-09-09 installed macOS arm64 observation](evidence/youtube-player-macos-2026-09-09.json) records the release ZIP hash, actual HTTP Referer, media-time advancement, seek to 30 seconds, pause and 1.5× rate. The screenshot was inspected: the video, native controls and branding are visible, with application status below the iframe. Deterministic installed tests separately passed the listed security and failure journeys. This is not Windows evidence or a claim that every public video embeds successfully.

## CI provider restriction

The [2026-09-09 GitHub macOS observation](https://github.com/qisoft/open-chords/actions/runs/34362660401) sent the required Referer, but YouTube displayed a [sign-in bot challenge](evidence/youtube-player-ci-bot-challenge-2026-09-09.png) and media time remained at zero. The preceding eight installed tests passed. This is a failed live observation; installed acceptance remains open. The live observation is now an explicit workflow run, while pull-request CI checks deterministic behavior. Local installed macOS playback passed separately. No cookies, account credentials or challenge bypass are introduced to make the CI observation pass.

That observation also exposed a trailing provider `ready` event after its error. The adapter now preserves the error until the provider reports actual playback. The external-provider fixture reproduces the event ordering, and the renderer test verifies error retention and explicit playback recovery.

## First Play from application controls

The user reported successful Windows playback, pause/resume, seek/rate, closing and Offline Mode with the PR #87 artifact, after an initial click inside YouTube. Subsequent application Play/Pause commands worked. The exact Windows version was not supplied, so this report is not a complete Windows 11 acceptance record.

For the first-Play change, the user explicitly waived another manual Windows pass and accepted macOS validation plus Windows CI. This waiver does not turn macOS results into Windows live-provider evidence or waive the separate Narrator gate.

The installed regression replaces only provider responses and plays real unmuted WAV media in a cross-origin iframe. It clicks the primary application's Play control without interacting with the player, checks actual media-time advancement and observes user activation with CDP `userGesture: false`. Playwright `page.evaluate` must not be used for that observation because it itself grants activation. The previous policy failed this scenario. The opt-in live test now also starts through application controls, retaining Referer, time advancement, seek, rate and pause assertions.
