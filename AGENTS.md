## Open Chords testing

- Run tests only in Docker with an isolated display, in CI, or on a remote machine. Never run tests directly on the user's computer, including unit, integration, end-to-end, smoke, background and headless tests. This also applies to commands that trigger tests automatically.
- If isolation is unavailable, skip the tests and report what remains unverified.
- Never open test windows or take desktop focus. Launch the app on the user's desktop only on explicit request. A request to show the app does not authorize local tests.
