import { z } from "zod";

import { DesktopMessageIdSchema } from "./identifiers.ts";

const id = DesktopMessageIdSchema;
export const AlignmentActionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("karaoke"),
    projectId: id,
    lyricsDocumentId: id,
    alignmentId: id,
    retry: z.boolean(),
  }),
  z.strictObject({ type: z.literal("status"), projectId: id }),
  z.strictObject({ type: z.literal("start"), projectId: id, expectedProjectRevisionId: id }),
  z.strictObject({ type: z.literal("cancel"), projectId: id, jobId: id }),
  z.strictObject({ type: z.literal("retry"), projectId: id, jobId: id }),
  z.strictObject({
    type: z.literal("select"),
    projectId: id,
    expectedProjectRevisionId: id,
    alignmentId: id,
  }),
]);
export const AlignmentJobSummarySchema = z.strictObject({
  id,
  projectId: id,
  lyricsDocumentId: id,
  analysisRevisionId: id,
  state: z.enum([
    "blocked",
    "queued",
    "running",
    "succeeded",
    "retryable",
    "cancelled",
    "awaiting_confirmation",
  ]),
  blockedReasons: z
    .array(z.enum(["missing_pack", "unsupported_language", "missing_runtime", "runtime_failure"]))
    .max(4),
  alignmentId: id.optional(),
  stage: z
    .enum([
      "waiting_for_cpu",
      "verifying_runtime",
      "staging",
      "aligning",
      "cleanup",
      "validating",
      "completed",
    ])
    .optional(),
  cleanupPending: z.boolean(),
  elapsedMs: z.number().int().nonnegative(),
  failure: z
    .enum(["integrity", "protocol", "cleanup", "worker", "interrupted", "storage"])
    .optional(),
  circuitOpen: z.boolean(),
});
export type AlignmentAction = z.infer<typeof AlignmentActionSchema>;
export type AlignmentJobSummary = z.infer<typeof AlignmentJobSummarySchema>;

export const KaraokeTimingSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("ready"),
    times: z.array(z.array(z.number().int().nonnegative()).max(16000)).max(1000),
  }),
  z.strictObject({
    state: z.enum(["unavailable", "queued", "voice", "music", "echora", "failed"]),
  }),
]);
export type KaraokeTiming = z.infer<typeof KaraokeTimingSchema>;
