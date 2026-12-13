import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 256 * 1024;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Callers pass only application-owned stages, counters, and filtered failure codes.
export function createYouTubeImportLog(stateRoot: string, now = () => Date.now()) {
  const directory = join(stateRoot, "logs");
  const path = join(directory, "youtube-import.log");
  function maintain() {
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file?.size) return 0;
    const cutoff = now() - MAX_AGE_MS;
    const lines =
      file.size <= MAX_BYTES && file.mtimeMs > cutoff ? readFileSync(path, "utf8").split("\n") : [];
    const retained = lines
      .filter((line) => Date.parse(line.slice(0, 24)) > cutoff)
      .map((line) => line + "\n")
      .join("");
    const size = Buffer.byteLength(retained);
    if (size !== file.size) writeFileSync(path, retained, { mode: 0o600 });
    return size;
  }
  function trace(event: string) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const line = new Date(now()).toISOString() + " " + event + "\n";
      const size = Buffer.byteLength(line);
      if (size > MAX_BYTES) return;
      if (maintain() + size > MAX_BYTES) writeFileSync(path, line, { mode: 0o600 });
      else appendFileSync(path, line, { mode: 0o600 });
    } catch {
      // A full or read-only log directory must not prevent song import.
    }
  }
  try {
    maintain();
  } catch {
    /* Logging is optional. */
  }
  return {
    get path() {
      maintain();
      return path;
    },
    trace,
  };
}
