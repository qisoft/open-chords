import { z } from "zod";

import { StableIdSchema } from "./identifiers.ts";
import type { ProjectContract, LyricsDocument } from "./schema.ts";

const sha = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const id = z.string().min(1).max(160);
export const LyricsAnchorSchema = z.strictObject({
  id: StableIdSchema,
  lyricsDocumentId: StableIdSchema,
  analysisRevisionId: StableIdSchema,
  firstTokenId: StableIdSchema,
  lastTokenId: StableIdSchema,
  startSample: z.number().int().nonnegative(),
  endSample: z.number().int().positive(),
});
export type LyricsAnchor = z.infer<typeof LyricsAnchorSchema>;
export const AlignmentRecipeSchema = z.strictObject({
  version: z.literal("1.0"),
  projectId: StableIdSchema,
  lyricsDocumentId: StableIdSchema,
  documentHash: sha,
  analysisRevisionId: StableIdSchema,
  revisionHash: sha,
  canonicalAudioFingerprint: sha,
  durationSamples: z.number().int().positive(),
  sampleRate: z.number().int().positive(),
  normalization: z.literal("unicode_nfkc_lower_v1"),
  anchors: z.array(LyricsAnchorSchema).max(1000),
  packId: id,
  runtimeId: id,
  runtimeManifestHash: z.union([z.string().regex(/^[a-f0-9]{64}$/), z.literal("unavailable")]),
  workerProfile: z.literal("kalpy_single_primary_v1_beam10_retry40"),
  artifacts: z
    .array(z.strictObject({ id, version: id, sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
    .max(2),
});
export const AlignmentProvenanceSchema = z.strictObject({
  recipe: AlignmentRecipeSchema,
  recipeHash: sha,
  resultHash: sha,
  qualityStatus: z.literal("benchmark_pending"),
});
export type AlignmentRecipe = z.infer<typeof AlignmentRecipeSchema>;

export function resolveLyricsAnchors(project: ProjectContract): LyricsAnchor[] {
  const active = project.activeView;
  if (!active) return [];
  const layer = project.editLayers.find((item) => item.id === active.editLayerId);
  if (!layer) return [];
  const transactions: typeof layer.transactions = [];
  const byId = new Map(layer.transactions.map((item) => [item.id, item]));
  let current = layer.transactions[active.editHistoryPosition - 1];
  while (current) {
    transactions.unshift(current);
    current =
      current.parentTransactionId === null ? undefined : byId.get(current.parentTransactionId);
  }
  const anchors = new Map<string, LyricsAnchor>();
  for (const transaction of transactions)
    for (const operation of transaction.operations) {
      if (operation.type === "set_lyrics_anchor")
        anchors.set(operation.anchor.id, operation.anchor);
      if (operation.type === "remove_lyrics_anchor") anchors.delete(operation.anchorId);
    }
  return structuredClone(
    [...anchors.values()].filter(
      (anchor) =>
        anchor.lyricsDocumentId === active.lyricsDocumentId &&
        anchor.analysisRevisionId === active.analysisRevisionId,
    ),
  );
}

// Match the annotation rule in sidecar/alignment/worker.py.
export function isLyricAnnotation(text: string) {
  const value = text.trim();
  return value.startsWith("[") && value.endsWith("]");
}

export function alignmentLanguage(document: Pick<LyricsDocument, "language" | "text">) {
  const language = document.language.split("-")[0];
  if (language !== "und") return language;
  const lyrics = document.text
    .split(/\r\n|\r|\n/)
    .filter((line) => !isLyricAnnotation(line))
    .join("\n");
  const letters = lyrics.match(/\p{L}/gu)?.length ?? 0;
  if (!letters) return undefined;
  const russian = lyrics.match(/[\u0430-\u044f\u0451]/giu)?.length ?? 0;
  const english = lyrics.match(/[a-z]/giu)?.length ?? 0;
  if (russian / letters > 0.7) return "ru";
  if (english / letters > 0.9) return "en";
  return undefined;
}
