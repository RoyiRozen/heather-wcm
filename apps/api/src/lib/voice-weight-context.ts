import { createLogger } from '../../../../packages/common/src/logger';
import {
  buildWeightPromptBlockFromContext,
  loadWeightContextForPatient,
  type WeightSnapshot,
} from '../../../../packages/triage/src/weight-log-evaluation';
import type { LLMStreamRouter } from '../llm/streamRouter';

const logger = createLogger('voice-weight-context');

export type AssessmentWeightSessionFields = {
  patientId?: string;
  assessmentWeightPromptBlock?: string;
  cachedWeightSnapshot?: WeightSnapshot | null;
  useDevPatientClock?: boolean;
};

/**
 * At assessment phase start: load last weight from DB, cache on session + router,
 * and build prompt text for Heather (not from transcript).
 */
export async function ensureAssessmentWeightContext(
  session: AssessmentWeightSessionFields,
  llmRouter: LLMStreamRouter,
  language: 'en' | 'es' = 'en'
): Promise<void> {
  if (!session.patientId) return;
  if (session.cachedWeightSnapshot && session.assessmentWeightPromptBlock) {
    llmRouter.setCachedWeightSnapshot(session.cachedWeightSnapshot);
    return;
  }

  // 4.1 (2026-08-20): load BOTH the latest measured reading and the discharge
  // baseline. cachedWeightSnapshot stays the measured log only — a baseline
  // must never be passed as cachedPrevious — while the prompt names the
  // discharge weight as the anchor ("At discharge you were 182…") instead of
  // the old "No prior weight on file, ask for a baseline".
  const context = await loadWeightContextForPatient(session.patientId, {
    useDevPatientClock: session.useDevPatientClock === true,
  });
  session.cachedWeightSnapshot = context.latest;
  llmRouter.setCachedWeightSnapshot(context.latest);

  session.assessmentWeightPromptBlock = buildWeightPromptBlockFromContext(context, language);
  logger.info('Assessment weight context cached', {
    patientId: session.patientId,
    weightLbs: context.latest?.weightLbs ?? null,
    loggedAt: context.latest?.loggedAt ?? null,
    baselineWeightLbs: context.baseline?.weightLbs ?? null,
    baselineSource: context.baseline?.source ?? null,
  });
}
