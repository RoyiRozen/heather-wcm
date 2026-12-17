/**
 * Patient-stated fluid goal capture (4.3, 2026-08-20).
 *
 * Nadine, call 2: "i specified my goal and heather converted L to cups which is
 * good" — but nothing saved it, so next call it was "not on file" again. When a
 * patient states their fluid limit on a call and the chart has none, record it
 * as PATIENT-REPORTED (caseContext.patientReportedFluidTargetMl) and raise one
 * care-team pending item to confirm it against the chart. The chart field
 * (hfProfile.fluidTargetMl) is NEVER written from a patient statement.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { formatMlAsCups } from './hf-profile-context';

const logger = createLogger('fluid-goal-capture');

/** Goal framing — the patient describing a LIMIT, not what they drank today. */
const FLUID_GOAL_WORDS =
  /\b(limit|goal|restriction|restricted|supposed to|allowed|told me|no more than|at most|keep (?:it|myself) (?:under|to|at))\b/i;

const FLUID_VOLUME =
  /(\d+(?:\.\d+)?)\s*(cups?|glasses?|liters?|litres?|ml|milliliters?|millilitres?|ounces?|oz)\b|(\d+(?:\.\d+)?)\s*l\b/i;

const ML_PER_UNIT: Record<string, number> = {
  cup: 240,
  glass: 240,
  liter: 1000,
  litre: 1000,
  l: 1000,
  ml: 1,
  milliliter: 1,
  millilitre: 1,
  ounce: 30,
  oz: 30,
};

function unitToMl(rawUnit: string): number | null {
  const unit = rawUnit.toLowerCase().replace(/s$/, '');
  return ML_PER_UNIT[unit] ?? null;
}

export function detectPatientStatedFluidGoal(
  transcript: string
): { ml: number; statedText: string } | null {
  if (!transcript?.trim()) return null;
  // Clause-scoped so "my limit is 2 liters. I drank 10 cups" cannot mix.
  for (const clause of transcript.split(/[.!?;\n]+/)) {
    if (!FLUID_GOAL_WORDS.test(clause)) continue;
    const match = clause.match(FLUID_VOLUME);
    if (!match) continue;
    const value = parseFloat(match[1] ?? match[3] ?? '');
    const unit = match[2] ?? 'l';
    const perMl = unitToMl(unit);
    if (!Number.isFinite(value) || !perMl) continue;
    const ml = Math.round(value * perMl);
    // Sanity: a daily fluid limit is roughly 0.5–4 liters.
    if (ml < 500 || ml > 4000) continue;
    return { ml, statedText: clause.trim().slice(0, 200) };
  }
  return null;
}

export async function recordPatientReportedFluidGoal(
  patientId: string,
  goal: { ml: number; statedText: string }
): Promise<void> {
  const [patient, hfProfile] = await Promise.all([
    patientRepository.findById(patientId),
    hfPatientProfileRepository.findByPatientId(patientId).catch(() => null),
  ]);
  if (!patient) return;

  // A chart target (or an explicit no-restriction) owns the field; the
  // patient-reported value only fills the gap.
  if (hfProfile?.fluidTargetMl != null || hfProfile?.fluidRestrictionWaived) {
    return;
  }

  let context: Record<string, unknown> = {};
  try {
    context = patient.caseContext ? (JSON.parse(patient.caseContext) as Record<string, unknown>) : {};
  } catch {
    context = {};
  }

  if (context.patientReportedFluidTargetMl === goal.ml) {
    return; // already recorded — no duplicate pending item
  }

  context.patientReportedFluidTargetMl = goal.ml;
  context.patientReportedFluidTargetStatedAt = new Date().toISOString();
  await patientRepository.updateCaseContext(patientId, JSON.stringify(context));

  await pendingItemRepository
    .create({
      patientId,
      itemType: 'confirm_fluid_limit',
      description: `Patient stated a fluid limit of about ${formatMlAsCups(goal.ml)} per day (~${goal.ml} ml) on a call ("${goal.statedText}"). Confirm the fluid limit against the chart and record it on the HF profile.`,
      status: 'pending',
    })
    .catch((error) => {
      logger.warn('Failed to create confirm-fluid-limit pending item (goal still recorded)', {
        patientId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

  logger.info('Recorded patient-reported fluid goal', {
    callflowEvent: 'voice.fluid_goal.recorded',
    patientId,
    ml: goal.ml,
  });
}
