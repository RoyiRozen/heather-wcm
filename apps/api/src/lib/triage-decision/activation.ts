/**
 * Is the triage decision LIVE for this phone call? Resolved once per call,
 * before the tool list is pushed. Mode first, so anything but "live" does no
 * lookup. First version: ED at-home phone calls only. Never the in-ED session,
 * wound care, or a call where the (dark) symptom check runs. Any doubt = false
 * = today's tool and prompt, byte for byte.
 */
import { resolveTriageOrgSlug as resolveTriageOrgSlugOnce } from './shadow';

/**
 * Nov 27, 2026: one failed organization lookup used to switch the decision off
 * for the whole call (old rules). It is tried once more first.
 */
async function resolveTriageOrgSlug(input: { patientId: string | null; organizationId?: string | null }): Promise<string | null> {
  try {
    return await resolveTriageOrgSlugOnce(input);
  } catch {
    return resolveTriageOrgSlugOnce(input);
  }
}
import { triageDecisionMode, triageDecisionOrgSlugs, type TriageDecisionMode } from './settings';

export interface TriageLiveCallInput {
  patientId: string | null | undefined;
  organizationId?: string | null;
  edLane: boolean;
  inEdSession: boolean;
  woundCare: boolean;
  symptomCheckActive: boolean;
}

/**
 * Nov 25, 2026: the in-ED session's rule for a symptom the patient came in
 * with (TRIAGE_IN_ED_PROMPT_BLOCK, and the education tool answering from the
 * papers). Same switch and organizations as the live triage decision; only the
 * in-ED session, never wound care. Any doubt = false = today's session.
 */
export async function isTriageInEdRuleForCall(
  input: TriageLiveCallInput,
  deps: { mode?: TriageDecisionMode; orgSlug?: typeof resolveTriageOrgSlug } = {}
): Promise<boolean> {
  if ((deps.mode ?? triageDecisionMode()) !== 'live') return false;
  if (!input.patientId || !input.edLane || !input.inEdSession || input.woundCare) return false;
  try {
    const slug = await (deps.orgSlug ?? resolveTriageOrgSlug)({ patientId: input.patientId, organizationId: input.organizationId });
    return Boolean(slug && triageDecisionOrgSlugs().has(slug.toLowerCase()));
  } catch {
    return false;
  }
}

/**
 * Nov 25, 2026 (step 5): is the triage decision live for this ED TEXT? Same
 * switch and organizations as the calls; never while the (dark) symptom check
 * runs on the text. Any doubt = false = today's text path.
 */
export async function isTriageDecisionLiveForText(
  input: { patientId: string | null | undefined; organizationId?: string | null; edLane: boolean; symptomCheckActive: boolean },
  deps: { mode?: TriageDecisionMode; orgSlug?: typeof resolveTriageOrgSlug } = {}
): Promise<boolean> {
  if ((deps.mode ?? triageDecisionMode()) !== 'live') return false;
  if (!input.patientId || !input.edLane || input.symptomCheckActive) return false;
  try {
    const slug = await (deps.orgSlug ?? resolveTriageOrgSlug)({ patientId: input.patientId, organizationId: input.organizationId });
    return Boolean(slug && triageDecisionOrgSlugs().has(slug.toLowerCase()));
  } catch {
    return false;
  }
}

export async function isTriageDecisionLiveForCall(
  input: TriageLiveCallInput,
  deps: { mode?: TriageDecisionMode; orgSlug?: typeof resolveTriageOrgSlug } = {}
): Promise<boolean> {
  if ((deps.mode ?? triageDecisionMode()) !== 'live') return false;
  if (!input.patientId || !input.edLane || input.inEdSession || input.woundCare || input.symptomCheckActive) return false;
  try {
    const slug = await (deps.orgSlug ?? resolveTriageOrgSlug)({ patientId: input.patientId, organizationId: input.organizationId });
    return Boolean(slug && triageDecisionOrgSlugs().has(slug.toLowerCase()));
  } catch {
    return false;
  }
}
