export { loadInstructions } from './load';
export { applyPatch, applyToText, type PatchOutcome } from './patch';
export {
  isApplicable,
  parseInstructionsLenient,
  parseStepLenient,
  type Dropped,
  type ParsedInstructions,
  type StepParse,
} from './normalise';
export { execute, type ExecuteOptions, type ExecuteReport } from './execute';
export {
  instructionsSchema,
  planStepSchema,
  planTargetSchema,
  type PlanTarget,
  type Instructions,
  type Operation,
  type PlanStep,
} from './schema';
export { assertPlanTarget, assertSameTarget, workspaceRootId } from './target';
export { assertNoLinks, resolveInside, UnsafePathError } from './safety';
