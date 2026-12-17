/**
 * The call agenda on a wound care call (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * `weight` and `fluids_salt` are required HF topics; a wound care call has no
 * daily weight and no fluid plan, so both are pre-resolved `not_applicable`
 * (the end_conversation completion gate then never waits on them). Every
 * other call's agenda is returned unchanged.
 */
import type { CallAgenda } from '../voice-stage-context';
import type { WoundCareCallInputs } from '../wound-pathway-types';
import { WOUND_CARE_VARIANT } from '../../../../../packages/storage/src/lib/call-zero-touchpoint';
import { isFeatureEnabled } from '../feature-flags';
import { applyEdCallAgenda } from '../ed-call-agenda';

export function isWoundCareVoiceCall(
  callVariant: string | null | undefined,
  woundCare: WoundCareCallInputs | undefined
): boolean {
  return callVariant === WOUND_CARE_VARIANT && Boolean(woundCare) && isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL');
}

/** A wound care call is an ED call: the same agenda rule (ed-call-agenda.ts). */
export function applyWoundCareAgenda(agenda: CallAgenda, woundCall: boolean): CallAgenda {
  return applyEdCallAgenda(agenda, woundCall);
}
