import { it, expect } from "vitest";

import {
  proofMediaResponse,
  ACQUISITION_PROOF_MEDIA,
} from "../apps/desktop/src/main/acquisition-proof-fixture.ts";

it("honors randomized 8 MiB chunk requests and clamps the packaged fixture to EOF", async () => {
  for (const end of [7969177, 8388607]) {
    const response = proofMediaResponse(ACQUISITION_PROOF_MEDIA, `bytes=0-${end}`);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(
      `bytes 0-${ACQUISITION_PROOF_MEDIA.length - 1}/${ACQUISITION_PROOF_MEDIA.length}`,
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(ACQUISITION_PROOF_MEDIA);
  }
  expect(proofMediaResponse(ACQUISITION_PROOF_MEDIA, "bytes=0-8388608").status).toBe(403);
  expect(proofMediaResponse(ACQUISITION_PROOF_MEDIA, "bytes=8388608-16777215").status).toBe(416);
});
