/**
 * Shadow mode for the triage decision (docs/triage-decision/PLAN.md, step 2).
 *
 * When Heather's ED symptom tool has decided the way it does today, this runs
 * the new decision on the same words and records both in triage_decisions, so
 * the two can be compared before the new one is trusted. Nothing here changes
 * what Heather says: the caller fires it and does not wait.
 *
 * The ONE writer of triage_decisions. Never throws. Mode off = returns before
 * any lookup. Logs carry ids and codes only; the patient's words are hashed.
 */
import { createHash } from 'node:crypto';

import { createLogger } from '../../../../../packages/common/src/logger';
import { loadWhereToGoConfig } from '../../../../../packages/triage/src/where-to-go/config';
import type { WhereToGoConfig, WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';
import { buildTriageContext, factsFromAssessArgs } from '../../../../../packages/triage/src/triage-decision/context';
import { decideFloor, factsText, nextRequiredQuestion, verifyProposal, type FloorNet } from '../../../../../packages/triage/src/triage-decision/decide';
import { universalFloorNet } from '../../../../../packages/triage/src/triage-decision/floor';
import { TRIAGE_DECISION_PROMPT_VERSION } from '../../../../../packages/triage/src/triage-decision/prompt';
import type { TriageDecision } from '../../../../../packages/triage/src/triage-decision/types';
import type { NewTriageDecisionRow } from '../../../../../packages/storage/src/schema';
import { proposeTriage, type ProposeResult } from './propose';
import { triageDecisionMode, triageDecisionOrgSlugs, type TriageDecisionMode } from './settings';

const logger = createLogger('triage-decision');

export interface TriageShadowInput {
  /** The assess_ed_symptom arguments, as Heather passed them. */
  args: Record<string, unknown>;
  /** What today's logic decided for these words (RED / YELLOW / GREEN / UNCLEAR), when it decided. */
  todayTier: string | null;
  patientId: string | null;
  organizationId?: string | null;
  transcriptId?: string | null;
  channel: 'voice' | 'sms' | 'web';
  inEdSession?: boolean;
  whereToGo?: WhereToGoConversation;
}

export interface TriageShadowDeps {
  mode?: TriageDecisionMode;
  /** The patient's organization slug, or null. Absent = the real lookups. */
  orgSlug?: (input: { patientId: string | null; organizationId?: string | null }) => Promise<string | null>;
  propose?: typeof proposeTriage;
  record?: (row: NewTriageDecisionRow) => Promise<void>;
  loadConfig?: () => WhereToGoConfig | null;
  floorNet?: FloorNet;
  now?: () => Date;
}

export type TriageShadowOutcome = 'off' | 'org' | 'no_words' | 'recorded' | 'failed';

const ORG_SLUG_CACHE_MS = 5 * 60 * 1000;
const orgSlugCache = new Map<string, { slug: string | null; at: number }>();

export async function resolveTriageOrgSlug(input: { patientId: string | null; organizationId?: string | null }): Promise<string | null> {
  let organizationId = input.organizationId ?? null;
  if (!organizationId && input.patientId) {
    const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
    organizationId = (await patientRepository.findById(input.patientId))?.organizationId ?? null;
  }
  if (!organizationId) return null;
  const cached = orgSlugCache.get(organizationId);
  if (cached && Date.now() - cached.at < ORG_SLUG_CACHE_MS) return cached.slug;
  const { organizationRepository } = await import('../../../../../packages/storage/src/repositories/organization-repository');
  const slug = (await organizationRepository.getById(organizationId))?.slug ?? null;
  orgSlugCache.set(organizationId, { slug, at: Date.now() });
  return slug;
}

/** The one insert into triage_decisions (shadow rows here, live rows from live.ts). */
export async function writeTriageDecisionRow(row: NewTriageDecisionRow): Promise<void> {
  const { triageDecisionRepository } = await import('../../../../../packages/storage/src/repositories/triage-decision-repository');
  await triageDecisionRepository.insert(row);
}

export async function runTriageShadow(input: TriageShadowInput, deps: TriageShadowDeps = {}): Promise<TriageShadowOutcome> {
  const mode = deps.mode ?? triageDecisionMode();
  if (mode === 'off') return 'off';
  try {
    const slug = await (deps.orgSlug ?? resolveTriageOrgSlug)({ patientId: input.patientId, organizationId: input.organizationId });
    if (!slug || !triageDecisionOrgSlugs().has(slug.toLowerCase())) return 'org';

    const facts = factsFromAssessArgs(input.args);
    if (!facts.patientWords) return 'no_words';
    const setting = input.inEdSession ? 'in_ed' : 'at_home';
    const context = buildTriageContext({
      config: (deps.loadConfig ?? loadWhereToGoConfig)(),
      conversation: input.whereToGo,
      channel: input.channel,
      setting,
    });

    // The order of decide.ts. In shadow the model is also asked while the
    // baseline question is still owed (step 'asking'), so there is something to
    // compare with today's tier before the tool carries the baseline fields.
    const floor = decideFloor(facts, deps.floorNet ?? universalFloorNet);
    const question = floor ? null : nextRequiredQuestion(facts, setting);
    let proposed: ProposeResult | null = null;
    let decision: TriageDecision | null = floor;
    if (!floor) {
      proposed = await (deps.propose ?? proposeTriage)({ facts, context, patientId: input.patientId });
      decision = verifyProposal(proposed.proposal, facts, context);
    }

    const row: NewTriageDecisionRow = {
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      channel: input.channel,
      setting,
      mode,
      step: question ? 'asking' : 'decided',
      askingKey: question?.key ?? null,
      todayTier: input.todayTier,
      destination: decision?.destination ?? null,
      careTeam: decision?.careTeam ?? null,
      tier: decision?.tier ?? null,
      decidedBy: decision?.decidedBy ?? null,
      redSignId: decision?.redSignId ?? null,
      adjustments: decision?.adjustments ?? [],
      comparedToDischarge: facts.comparedToDischarge,
      happeningNow: facts.happeningNow,
      proposalStatus: proposed?.status ?? 'not_needed',
      reason: decision?.reason ? decision.reason.slice(0, 240) : null,
      promptVersion: TRIAGE_DECISION_PROMPT_VERSION,
      model: proposed?.model ?? null,
      latencyMs: proposed?.latencyMs ?? null,
      wordsSha256: createHash('sha256').update(factsText(facts)).digest('hex'),
      ...(deps.now ? { createdAt: deps.now() } : {}),
    };
    await (deps.record ?? writeTriageDecisionRow)(row);
    logger.info('Triage decision recorded (shadow)', {
      callflowEvent: 'triage_decision.shadow',
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      channel: input.channel,
      step: row.step,
      todayTier: row.todayTier,
      tier: row.tier,
      destination: row.destination,
      careTeam: row.careTeam,
      decidedBy: row.decidedBy,
      proposalStatus: row.proposalStatus,
      latencyMs: row.latencyMs,
      adjustments: row.adjustments,
    });
    return 'recorded';
  } catch (error) {
    logger.warn('Triage decision shadow failed (ignored)', {
      callflowEvent: 'triage_decision.shadow_failed',
      patientId: input.patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}
