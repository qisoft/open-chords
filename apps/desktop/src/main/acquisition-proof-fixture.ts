// Synthetic 0.1-second sine and black-frame progressive MP4; no user media.
// SHA-256: 9cb7ed2df5d6343d8cb6b8824cc66851944749cde633a9075fc4790cd03d8db5
export function oversizedDurationFixture() {
  const media = Buffer.from(ACQUISITION_PROOF_MEDIA);
  for (const atom of ["mvhd", "mdhd"])
    for (let index = media.indexOf(atom); index !== -1; index = media.indexOf(atom, index + 4))
      media.writeUInt32BE(3601 * media.readUInt32BE(index + 16), index + 20);
  for (let index = media.indexOf("tkhd"); index !== -1; index = media.indexOf("tkhd", index + 4))
    media.writeUInt32BE(3601000, index + 24);
  for (let index = media.indexOf("elst"); index !== -1; index = media.indexOf("elst", index + 4))
    media.writeUInt32BE(3601000, index + 12);
  for (let index = media.indexOf("stts"); index !== -1; index = media.indexOf("stts", index + 4))
    for (let entry = 0; entry < media.readUInt32BE(index + 8); entry++)
      media.writeUInt32BE(48000 * 3601, index + 16 + entry * 8);
  return media;
}

export const ACQUISITION_PROOF_MEDIA = Buffer.from(
  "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",
  "base64",
);

export function proofMediaResponse(
  responseMedia: Uint8Array,
  requestedRange: string | undefined,
  stall?: { requested: () => void; cancelled: () => void },
) {
  const range = /^bytes=(\d+)-(\d+)$/.exec(requestedRange ?? "");
  if (!range) return new Response(null, { status: 403 });
  const start = Number(range[1]);
  const requestedEnd = Number(range[2]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    requestedEnd < start ||
    requestedEnd - start >= 8 * 1024 * 1024
  )
    return new Response(null, { status: 403 });
  if (start >= responseMedia.length)
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${responseMedia.length}` },
    });
  const end = Math.min(requestedEnd, responseMedia.length - 1);
  const data = new Uint8Array(responseMedia.subarray(start, end + 1));
  const body = stall
    ? new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(data.subarray(0, 1024));
        },
        pull() {
          stall.requested();
          return new Promise<void>(() => undefined);
        },
        cancel() {
          stall.cancelled();
        },
      })
    : data;
  return new Response(body, {
    status: 206,
    headers: {
      "content-type": "video/mp4",
      "content-length": String(data.length),
      "content-range": `bytes ${start}-${end}/${responseMedia.length}`,
    },
  });
}
