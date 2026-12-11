import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Callers pass only application-owned stages, counters, and filtered failure codes.
export function createYouTubeImportLog(stateRoot: string) {
  const directory = join(stateRoot, "logs");
  const path = join(directory, "youtube-import.log");
  function trace(event: string) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const line = new Date().toISOString() + " " + event + "\n";
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= 256 * 1024)
        writeFileSync(path, line, { mode: 0o600 });
      else appendFileSync(path, line, { mode: 0o600 });
    } catch {
      // A full or read-only log directory must not prevent song import.
    }
  }
  return { path, trace };
}
