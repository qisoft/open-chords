import { resolvePracticeLoop } from "./practice.ts";
export {
  alignmentLanguage,
  isLyricAnnotation,
  AlignmentRecipeSchema,
  AlignmentProvenanceSchema,
  LyricsAnchorSchema,
  resolveLyricsAnchors,
  type LyricsAnchor,
  type AlignmentRecipe,
} from "./alignment.ts";
export {
  EditHistoryActionSchema,
  EditMappingActionSchema,
  reviewEditMapping,
  type EditHistoryAction,
  type EditMappingConflict,
} from "./edit-history.ts";
export { canonicalSerialize } from "./canonical.ts";
export {
  captureJsonExport,
  parseJsonExport,
  serializeJsonExport,
  JsonExportOptionsSchema,
  OpenChordsJsonSnapshotSchema,
  type OpenChordsJsonSnapshot,
} from "./json-export.ts";
export {
  ANALYSIS_CAPABILITY_STAGES,
  ANALYSIS_MAIN_STAGES,
  ANALYSIS_PIPELINE_STAGES,
  ANALYSIS_RUNNER_PREFIX_STAGES,
  ANALYSIS_RUNNER_SUFFIX_STAGES,
  AnalysisCandidateIdentitySchema,
  AnalysisManifestSchema,
  AnalysisPipelineStageSchema,
  AnalysisRecipeSchema,
  AnalysisStageOutcomeSchema,
  analysisPipelineForCapabilities,
  analysisRunnerPipelineForCapabilities,
  canonicalAnalysisManifestContent,
  canonicalAnalysisOutputContents,
  canonicalAnalysisRecipeContent,
  validateAnalysisManifestProvenance,
  type AnalysisCandidateIdentity,
  type AnalysisManifest,
  type AnalysisRecipe,
} from "./analysis.ts";
export { materializeEffectiveTimeline, type EffectiveTimeline } from "./projection.ts";
export {
  AnalysisRevisionSchema,
  EditTransactionSchema,
  ImportOriginSchema,
  MusicalTimelineSchema,
  ProjectContractSchema,
  StableIdSchema,
  type AnalysisRevision,
  type EditTransaction,
  type ImportOrigin,
  type LyricsAlignment,
  type LyricsDocument,
  type MusicalTimeline,
  type ProjectContract,
} from "./schema.ts";

import { validateProjectInvariants, validateTimelineInvariants } from "./invariants.ts";
import {
  materializeEffectiveTimeline,
  validateCommittedEditLayerProjections,
} from "./projection.ts";
import {
  MusicalTimelineSchema,
  ProjectContractSchema,
  type MusicalTimeline,
  type ProjectContract,
} from "./schema.ts";

export function parseAnalysisTimeline(input: unknown, durationSamples: number): MusicalTimeline {
  if (!Number.isSafeInteger(durationSamples) || durationSamples <= 0) {
    throw new Error("Analysis Timeline duration must be a positive safe integer");
  }
  const timeline = MusicalTimelineSchema.parse(input);
  validateTimelineInvariants(timeline, durationSamples);
  return timeline;
}

export function parseProjectContract(input: unknown): ProjectContract {
  const project = ProjectContractSchema.parse(input);
  const [major] = project.schemaVersion.split(".").map(Number);
  if (major !== 1) throw new Error(`Unsupported Project contract major version ${String(major)}`);
  validateProjectInvariants(project);
  validateCommittedEditLayerProjections(project);
  if (project.activeView !== null) materializeEffectiveTimeline(project);
  if (project.practice?.loop?.status === "ready" && resolvePracticeLoop(project) === null)
    throw new Error("Ready practice loop must reference contiguous active Bars");
  return project;
}
export {
  applyPracticeAction,
  getPracticeState,
  resolvePracticeLoop,
  PracticeActionSchema,
  type PracticeAction,
  type PracticeState,
} from "./practice.ts";
export { reconcilePracticeState } from "./practice.ts";
export { presentChord, presentPitchClass, capoGuidance, pitchClassNumber } from "./presentation.ts";
export { chordSpokenName, chordSymbol, isPortableChordSymbol } from "./chord-symbol.ts";
export {
  EXPORT_LOSS_CODES,
  exportLoss,
  parseExportLoss,
  receiptLosses,
  type ExportLoss,
  type ExportLossCode,
} from "./export-losses.ts";
export {
  projectLeadSheet,
  type ChordCell,
  type LeadSheet,
  type LeadSheetRow,
  type LeadSheetSection,
} from "./lead-sheet.ts";
export { type LeadSheetDiagram } from "./lead-sheet-diagrams.ts";
export { serializeChordPro } from "./chordpro.ts";
export { projectLrc, type LrcProjection } from "./lrc.ts";
export { chordDiagram, type ChordDiagram } from "./diagrams.ts";
export { practiceCountIn, practiceNavigation } from "./practice.ts";
export {
  addLyricsDocument,
  LyricsInputSchema,
  type LyricsInput,
  type LyricsOrigin,
} from "./lyrics.ts";

export { mergeWordTiming, type TimingLine } from "./merge-word-timing.ts";
export { detectAttacks, previewLine, type Attack } from "./acoustic-cues.ts";
