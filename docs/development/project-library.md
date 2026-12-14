# Project Library

Issue [#39](https://github.com/qisoft/open-chords/issues/39) owns the durable, main-process Project Library. The renderer and preload never receive this interface, a host path, a Source Locator, or an Export Receipt location.

## Interface

`openProjectLibrary` returns one deep main-owned module. Its interface supports:

- creating, reading, and subscribing to committed Project snapshots;
- committing one validated Edit Transaction against an expected Project Revision;
- restoring and migrating a trusted prior revision, and publishing rollback as another revision;
- recoverable Library Trash, explicit permanent deletion, and age-bounded Empty Trash;
- validated relocation to a canonical local-disk directory while retaining the previous copy and reconciling failures against the durable location record.

The same interface is the production `ProjectAuthority` used by the typed desktop command gateway. Safely understood newer minor schemas remain readable but return `project_read_only` for mutation; unknown core semantics and unknown majors are rejected without being mislabeled as corruption or triggering Head recovery. Project Library records keep Source identity, private Locators, immutable Source Snapshots and metadata observations, Project Range, and Export Receipts beside the canonical Project envelope. Library-wide validation prevents one Source ID from changing identity, deduplicates equal local fingerprints or YouTube video IDs, and prevents a Snapshot or Metadata Observation ID from changing immutable content. Current mutable Locator authority is retained in a versioned durable Library-wide Source catalog with a last-known-good copy: distinct Locator IDs are additive, later verification/observation replaces an earlier state, and duplicate or conflicting equal-time states are rejected. Every catalog candidate is rebound to each referenced Source and revalidated as a complete record before use. New entries and their catalog are swapped into the live read snapshot together only after both catalog copies are durable. Before a corrupt primary is quarantined and recovered from the validated copy, durable recovery intent is recorded in a Library report. The catalog keeps current Locator state while any Project still references the Source, defers pruning entirely while a non-deleted damaged Project has unknown references, and therefore cannot regress another Project's read merely because the Project that supplied the newest observation was deleted. Snapshot validation binds local byte fingerprints or canonical YouTube acquisition video IDs to Source identity and retains byte size, provider format ID, named component version/hash records, policy provenance, bounded broker counters, and any available acquisition-time metadata observation references, which cannot postdate the Snapshot. Best-effort public metadata may be absent without invalidating an otherwise successful acquisition. Publication also verifies that the Project Range length matches the Project duration and fits a retained Source Snapshot. None of those main-only records cross the current IPC snapshot seam.

## Durable publication

Project payloads and Project Revision records are canonical JSON objects addressed by SHA-256. Each Project also has an immutable ordered revision-pointer ledger and one small `HEAD.json`. A mutation is published in this order:

1. build and validate the complete Project payload in Library-local staging;
2. write and sync the payload, Project Revision, revision pointer, and candidate Head, with the staging-directory entry made durable before pointer installation;
3. install the immutable objects and revision pointer;
4. atomically replace `HEAD.json`, sync the resulting file, and sync directories where the platform permits it;
5. reopen and validate the committed Head before returning success or notifying subscribers.

The project index is rewritten from verified Heads and is never used as authority. A Head must identify a member of one unambiguous, parent-linked revision-pointer chain. A durable pointer beyond the Head is unpublished crash residue and is discarded during immediate failure reconciliation or on open, including while an older corrupt Head is recovered; only successful atomic Head replacement makes that revision current. Tests inject failures after payload sync, after revision publication, immediately before Head replacement, and immediately after it; the live instance and a reopened Library expose exactly the old Head before replacement and the new complete Head after replacement, never a mixed payload.

## Startup and recovery

Startup uses durable staged Heads to identify and discard unpublished pointer tails, then removes abandoned staging directories before accepting work. Every active Head, revision object, content hash, Project envelope, domain invariant, Source record, and receipt is revalidated. If the active Head cannot be resolved, it is moved to `quarantine/` and the newest verified revision-pointer entry below any unpublished boundary is republished as Head. Recovery writes an explicit loss report. If both Head and its publication boundary are missing, or if no verified published revision exists, the Project remains listed as `damaged` and reads fail rather than guessing or silently inventing state.

Opening or restoring an older supported schema automatically runs registered migrations after preserving and validating its current revision. Envelope and Project schema versions may advance independently; the migration graph must be unique, bounded, and strictly advancing. The complete chain is evaluated and validated in memory, then published as one new Project Revision. A failed or unavailable step leaves the prior revision readable, unchanged, and read-only with an explicit migration-failure reason; restore returns that committed read-only revision and its failure state instead of implying that nothing was stored. Reconciled publication failures likewise retain the verified old or newly committed Head; an uncertain durability boundary blocks further mutation until reopen. Rollback can select the pre-migration backup, replay the current migration chain, and publish the result as a new rollback revision; it does not rewrite history or downgrade in place.

## Location and deletion policy

The state root holds the atomic active-location record, a durable in-progress relocation journal when needed, and the default Library directory. The active root and relocation targets are canonicalized before containment checks. Every fixed managed directory and per-Project directory must be a real directory canonically contained by the active root; symlinks and special files are rejected before traversal, mutation, deletion, or startup scavenging. Relocation requires an existing durable target parent, journals its canonical path and filesystem identity plus exact random staging, cleanup, and final target paths before copying, and rechecks that parent identity at each copy/install boundary. It marks owned artifacts, validates all active and trashed Projects, syncs the complete tree, renames the copy into place, and then atomically switches the location record. Cleanup first atomically claims an owned directory at its journaled random cleanup path, then revalidates the claimed directory and marker before removal; a retry re-syncs even an already absent cleanup entry before the journal can be cleared. A retry of the same canonical local target removes a journal-owned partial setup, safely removes an exact empty wrapper left before its marker was written, or discards a marked interrupted target before copying the authoritative current root again. Reopen scavenges a journal-owned wrapper after an already committed switch; unrelated or nonempty ambiguously owned paths are never removed. Any later failure first reconciles the live root against the durable record before cleanup is reported. The old Library is retained after successful relocation.

The default path policy resolves existing ancestors to prevent symlink bypasses, rejects UNC and Windows remote drives, requires a local macOS mount or an allowlisted persistent local Linux filesystem, and rejects volatile `tmpfs`/`ramfs` plus known cloud-sync path roots such as iCloud Drive/CloudStorage, OneDrive, Dropbox, and Google Drive. A platform adapter can make this policy stricter without changing the Project Library interface.

Deleting a Project first moves its owned records to Library Trash. Restore is reversible. Immediate permanent deletion requires the exact Project ID as confirmation; default Empty Trash selects records older than 30 days. Each lifecycle mutation reconciles its in-memory authority from disk after a post-move/delete failure. A parent-directory sync failure blocks further mutation and defers object collection until reopen establishes a durable state. After a durable permanent deletion, the Library reclaims only content-addressed objects that no remaining active or trashed revision references, and defers reclamation entirely while any Project is damaged. These operations remove Library-owned records only and never delete external Source media, export targets, or already-created archives.

The Library song action confirms the current revision and marks the Trash record for permanent deletion. Once the move is durable the song cannot be restored from Trash. Startup retries interrupted cleanup using the marked revisions. Cleanup checks every remaining revision, including ordinary Trash, before dropping shared media or acquisition evidence. It removes the song analysis journal and verified legacy YouTube recordings only within the current profile. User-selected WAV files and exports stay outside this operation.

## Verification

Run:

```sh
pnpm exec vitest run tests/project-library.test.ts
pnpm validate
```

The focused suite covers durable reopen, subscriber ordering, crash injection, Head-to-ledger verification, unpublished initial revision cleanup, corrupt-Head recovery, damaged visibility, newer-minor read-only behavior, startup migration and migration failure, migration/rollback history, reference-aware deletion and startup collection, Trash validation, relocation reconciliation and canonicalization, and index rebuilding.

## User-visible recovery

**Project recovery** is available beside the Library tools even when a Project cannot open. Named `recovery.perform` commands list active/damaged Projects and inspect only one selected Project. The renderer receives safe IDs, timestamps, revision reasons, compatibility and a structured Head recovery report; raw migration exceptions, paths, Source records and retained payloads are omitted. The most recent 100 revisions are listed, with an explicit count of earlier retained revisions. The list is bounded to 10,000 Projects and explicitly reports truncation.

A failed migration is shown as preserved read-only state. A newer unsupported schema is shown separately, and both cases refuse rollback and all normal writes. A damaged Project has no invented active Revision; the dialog directs the user to preserve the Library and import a compatible Portable Project Archive through the existing separate-copy workflow. **Open preserved Project** uses the existing bounded Project read capability.

On a writable Project, the user selects a previous Revision and confirms that exact selection before **Restore selected backup** becomes available. Main validates the confirmation and passes the current expected Head to the existing serialized Library rollback. A stale Head or an unavailable/foreign Revision cannot be published. The selected payload is migrated and validated under the current schema, then atomically committed as a new rollback Revision; existing history is retained. A failure requires refreshing the current Project state before another explicit attempt. No retry or downgrade runs automatically.

Service tests cover exact confirmation, stale Head refusal, durable reopen, migration failure with no leaked exception text, newer-schema write refusal and damaged-state reporting. Renderer CI tests explicit confirmation and the accessible dialog through real IPC. Installed CI performs a selected backup rollback through the bounded capability, terminates the application, and reopens its durable result. Native screen-reader acceptance remains a separate release gate.


## Installed lifecycle evidence

`tests/packaged/lifecycle.spec.ts` runs only in native GitHub CI against the ZIP assembled for that runner. It starts the extracted executable with developer runtime discovery variables removed (Windows retains an OS-only PATH for its PowerShell/CIM local-disk check), migrates a 1.0 Project through the built-in migration chain, inspects the preserved original revision through named recovery IPC, and restores it as a new current-schema rollback revision. After graceful shutdown it hashes all user data, removes the actual application directory, verifies byte-for-byte preservation, extracts the ZIP again and checks the durable revision and Offline Mode through the installed application. Seeded Model Store and Offline Media Cache files remain after reinstall.

A separate installed journey creates a 1.5 Project and verifies that the current application reports it read-only, rejects rollback through the same IPC capability, and preserves the original Head and content-addressed objects byte-for-byte after shutdown. Fixture setup uses the public host-side Library interface; all assertions of installed application behavior use the extracted executable and its real named IPC surface. Local validation only lists these tests; it never launches native e2e.

Application-directory removal is the applicable removal mechanism for the unsigned ZIP distribution. These tests do not demonstrate consumer first-launch security dialogs, native cleanup dialog interaction, screen-reader usability, or all release-matrix gates. Consumer installation, native cleanup and screen-reader acceptance require their own evidence; issue closure alone is not proof. Seed files prove preservation, not a claim that a language pack was successfully installed or an offline recording was actually played.


## Installed Windows cleanup confirmation

`tests/packaged/cleanup.spec.ts` starts the extracted Windows ZIP executable directly in cleanup mode with OS-only discovery. `tests/support/installed-cleanup-windows.ps1` uses Windows UI Automation, scoped to that process ID, to inspect the real OS dialogs and operate their confirmation checkboxes. It clicks the uniquely matched visible action label through Windows mouse input after verifying the foreground dialog, process ID, and window under the target point; the provider exposes these labels without an Invoke pattern. No Electron dialog adapter is replaced. The three journeys exercise unchecked category selection, final cancellation, and confirmed deletion of only the Model Store category. Each verifies default-unchecked confirmation, graceful process exit, byte-identical Project Library and Offline Mode settings, and preservation of unknown and external files. Seeded model bytes test deletion scope, not valid pack installation.

Native execution is exclusively in GitHub CI; local validation lists the scenarios without launching an application. CI results must be recorded before any native acceptance claim. Native-dialog automation does not demonstrate consumer first-launch acceptance or screen-reader usability.

## Installed macOS cleanup confirmation

The same three scenarios also select the macOS ZIP executable. `tests/support/installed-cleanup-macos.jxa` uses the OS `osascript` executable and System Events to find the exact application PID, inspect bounded native accessibility trees, verify default-unchecked checkboxes, and press uniquely named native buttons. It emits only fixed category/action names and observed confirmation state. The shared assertions require byte-identical Library, Offline Mode settings and unchecked Offline Media Cache preservation, while only the confirmed Model Store category may be deleted.

The [GitHub runner image provisions Accessibility and System Events permissions for osascript](https://github.com/actions/runner-images/blob/main/images/macos/scripts/build/configure-tccdb-macos.sh). The test does not change privacy permissions or replace application dialog APIs. Unavailable accessibility access fails the journey instead of recording a skipped native success. Local validation compiles the JXA script and lists tests; actual macOS interaction requires the current-head GitHub CI result.
