import { createHash, randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHUNK = 1024 * 1024;
const MAX_IN_MEMORY_BYTES = 8 * CHUNK;
const MAX_RECORDING_BYTES = 48_000 * 3600 * 2;

// The importing operation, current song, and each reader own independent references.
// A large recording is written only after its file name has been unlinked. Process
// exit (including a crash) closes the descriptor and reclaims the temporary storage.
export class SongRecording {
  #owners = 1;
  readonly #storage: FileHandle | Buffer;
  readonly length: number;
  readonly fingerprint: string;
  private constructor(storage: FileHandle | Buffer, length: number, fingerprint: string) {
    this.#storage = storage;
    this.length = length;
    this.fingerprint = fingerprint;
  }
  static fromBytes(bytes: Buffer) {
    return new SongRecording(
      bytes,
      bytes.length,
      "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    );
  }
  static async fromReader(
    length: number,
    read: (start: number, end: number) => Promise<Buffer>,
    signal: AbortSignal,
  ) {
    if (
      length <= 0 ||
      length > MAX_RECORDING_BYTES ||
      !Number.isSafeInteger(length) ||
      length % 2 !== 0
    )
      throw new Error("Recording exceeds the validated duration");
    signal.throwIfAborted();
    if (length <= MAX_IN_MEMORY_BYTES) {
      const bytes = await read(0, length);
      signal.throwIfAborted();
      if (bytes.length !== length) throw new Error("Incomplete recording");
      return SongRecording.fromBytes(bytes);
    }
    const path = join(tmpdir(), `oc-playback-${randomUUID()}`);
    const file = await open(path, "wx+", 0o600);
    try {
      await unlink(path);
      const hash = createHash("sha256");
      for (let start = 0; start < length; start += CHUNK) {
        signal.throwIfAborted();
        const end = Math.min(start + CHUNK, length);
        const chunk = await read(start, end);
        signal.throwIfAborted();
        if (chunk.length !== end - start) throw new Error("Incomplete recording");
        hash.update(chunk);
        await file.writeFile(chunk);
      }
      signal.throwIfAborted();
      return new SongRecording(file, length, "sha256:" + hash.digest("hex"));
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  retain() {
    if (!this.#owners) throw new Error("Recording has been released");
    this.#owners++;
    return this;
  }
  async release() {
    if (!this.#owners) throw new Error("Recording already released");
    if (--this.#owners === 0 && !Buffer.isBuffer(this.#storage)) await this.#storage.close();
  }
  async read(start: number, end: number) {
    if (
      !this.#owners ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end > this.length ||
      end < start
    )
      throw new Error("Invalid recording range");
    if (Buffer.isBuffer(this.#storage)) return Buffer.from(this.#storage.subarray(start, end));
    const bytes = Buffer.alloc(end - start);
    if (
      bytes.length &&
      (await this.#storage.read(bytes, 0, bytes.length, start)).bytesRead !== bytes.length
    )
      throw new Error("Incomplete playback read");
    return bytes;
  }
}
