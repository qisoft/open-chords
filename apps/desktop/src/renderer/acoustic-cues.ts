import { detectAttacks } from "@open-chords/domain";
export { detectAttacks, previewLine, type Attack } from "@open-chords/domain";
const rate = 12000;
export async function readAttacks(url: string, signal: AbortSignal) {
  const response = await fetch(url, { headers: { Range: "bytes=0-" }, signal });
  const size = Number(response.headers.get("Content-Length"));
  if (!response.ok || !size || size > 96 * 1024 * 1024) {
    await response.body?.cancel();
    return [];
  }
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  const context = new OfflineAudioContext(1, 1, rate);
  const buffer = await context.decodeAudioData(bytes);
  signal.throwIfAborted();
  return detectAttacks(buffer.getChannelData(0), signal);
}
