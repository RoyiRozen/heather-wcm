/**
 * Helpers for accessing MI script blocks from mi_scripts_map.json.
 *
 * The JSON is generated once from HF_Agent_MI_Scripts_Compendium.md by
 * scripts/generate-mi-scripts-json.cjs and committed to the repo.
 */

// Use require to avoid JSON module config issues across build environments.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const miScripts: {
  partA?: Record<string, Record<string, string[]>>;
  partB?: Record<string, Record<string, string[]>>;
} = (() => {
  try {
    // Relative to this file: ../../models/data/mi_scripts_map.json
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../../models/data/mi_scripts_map.json');
  } catch {
    // If the JSON hasn't been generated yet, surface a clear error at call time.
    return {};
  }
})();

const FALLBACK_MESSAGE =
  'MI script library is not available. Please ensure mi_scripts_map.json has been generated from HF_Agent_MI_Scripts_Compendium.md.';

/**
 * Get example language block for a given stage and category from PART B.
 */
export function getStageCategoryBlock(stage: string, category: string): string {
  if (!miScripts.partB) {
    return FALLBACK_MESSAGE;
  }

  const stageMap = miScripts.partB[stage];
  if (!stageMap) {
    return FALLBACK_MESSAGE;
  }

  const lines = stageMap[category];
  if (!lines || lines.length === 0) {
    return FALLBACK_MESSAGE;
  }

  // Join as a readable block, one line per example.
  return lines.join('\n');
}

/**
 * Heuristic mapping from stage to a default MI technique.
 * This is used to populate recommendedQuestionType for the stage-based tool.
 */
export function getRecommendedTechniqueForStage(stage: string): string {
  switch (stage) {
    case 'pre_contemplation':
      return 'open_ended_question';
    case 'contemplation':
      return 'exploring_gap';
    case 'preparation':
      return 'summary';
    case 'action':
      return 'affirmation';
    case 'maintenance':
      return 'normalizing';
    case 'relapse':
      return 'rolling_with_resistance';
    default:
      return 'open_ended_question';
  }
}

/**
 * Get example language block for a given technique and category from PART A.
 * This concatenates all example lines for that (questionType, category).
 */
export function getTechniqueCategoryBlock(questionType: string, category: string): string {
  if (!miScripts.partA) {
    return FALLBACK_MESSAGE;
  }

  const techniqueMap = miScripts.partA[questionType];
  if (!techniqueMap) {
    return FALLBACK_MESSAGE;
  }

  const lines = techniqueMap[category];
  if (!lines || lines.length === 0) {
    return FALLBACK_MESSAGE;
  }

  return lines.join('\n');
}

