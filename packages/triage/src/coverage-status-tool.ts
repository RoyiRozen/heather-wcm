import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { createLogger } from '../../common/src/logger';
import { coverageObservationRepository } from '../../storage/src/repositories/coverage-observation-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { pendingItemRepository } from '../../storage/src/repositories/pending-item-repository';
import { comparePayerToRecord } from './coverage-status';
import { logHeatherAction, logHeatherHandoff } from './heather-action-sites';

const logger = createLogger('coverage-status-tool');

export const COVERAGE_STATUS_TOOL_NAME = 'record_coverage_status';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** triage cannot import apps/api feature-flags; same parse, read directly (house pattern). */
export function isEdTransitionsEnabled(): boolean {
  const raw = process.env.FEATURE_ED_TRANSITIONS;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

type CoveragePayerClass =
  | 'commercial'
  | 'medicare'
  | 'medicaid'
  | 'uninsured'
  | 'unsure';

const COVERAGE_PAYER_CLASSES: CoveragePayerClass[] = [
  'commercial',
  'medicare',
  'medicaid',
  'uninsured',
  'unsure',
];

export function getCoverageStatusTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: COVERAGE_STATUS_TOOL_NAME,
      description:
        'Record what the patient says about their health coverage, in their words. Never ask for or repeat a member or policy number. Call once when coverage is discussed.',
      parameters: {
        type: 'object',
        properties: {
          payerClass: { type: 'string', enum: COVERAGE_PAYER_CLASSES },
          planLabel: { type: 'string' },
          hasCard: { type: 'boolean' },
          changedSinceVisit: { type: 'boolean' },
          detail: { type: 'string' },
        },
        required: ['payerClass'],
      },
    },
  };
}

/**
 * Withhold `record_coverage_status` from a tool list unless the patient it is
 * built for is on the ED transitions lane.
 *
 * `getPatientFacingAITools()` is GLOBAL — it takes no patient — so with the
 * flag on it advertised this tool to every SMS conversation, public chat,
 * playground session and eval run in the org, including HF check-ins and the
 * IRB-frozen WCM ED study arms. A TOOL SCHEMA IS PART OF THE PROMPT, so that
 * is a prompt diff for patients who are not in this lane at all.
 *
 * Every per-patient consumer therefore runs its list through this, and every
 * patient-LESS consumer passes `false` (nobody to be on a lane). The handler's
 * own lane + flag gates stay exactly as they are: this narrows the
 * ADVERTISEMENT, and the chokepoint still refuses the write.
 *
 * With the flag off the tool is not in the list at all, so this is a no-op —
 * which is why flag-off callers need no change.
 */
export function filterToolsForPatientLane<T extends { function: { name: string } }>(
  tools: T[],
  onLane: boolean
): T[] {
  if (onLane) return tools;
  return tools.filter((tool) => tool.function.name !== COVERAGE_STATUS_TOOL_NAME);
}

export function validateCoverageStatusArgs(functionArgs: string | object):
  | {
      payerClass: CoveragePayerClass;
      planLabel: string | null;
      hasCard: boolean | null;
      changedSinceVisit: boolean | null;
      detail: string | null;
    }
  | { error: string } {
  let args: Record<string, unknown>;
  try {
    const parsed =
      typeof functionArgs === 'string' ? JSON.parse(functionArgs || '{}') : functionArgs ?? {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: 'coverage status arguments must be an object' };
    }
    args = parsed as Record<string, unknown>;
  } catch {
    return { error: 'coverage status arguments must be valid JSON' };
  }

  if (!COVERAGE_PAYER_CLASSES.includes(args.payerClass as CoveragePayerClass)) {
    return {
      error: 'payerClass must be commercial, medicare, medicaid, uninsured, or unsure',
    };
  }

  const rawPlanLabel = typeof args.planLabel === 'string' ? args.planLabel : '';
  if (/\d{7,}/.test(rawPlanLabel)) {
    return { error: 'planLabel must not contain a member or policy number' };
  }

  const planLabel = rawPlanLabel.trim() ? rawPlanLabel.trim().slice(0, 120) : null;
  const detail =
    typeof args.detail === 'string' && args.detail.trim()
      ? args.detail.trim().slice(0, 500)
      : null;

  return {
    payerClass: args.payerClass as CoveragePayerClass,
    planLabel,
    hasCard: typeof args.hasCard === 'boolean' ? args.hasCard : null,
    changedSinceVisit:
      typeof args.changedSinceVisit === 'boolean' ? args.changedSinceVisit : null,
    detail,
  };
}

export interface CoverageStatusDeps {
  coverageObservationRepository?: typeof coverageObservationRepository;
  patientRepository?: typeof patientRepository;
  pendingItemRepository?: typeof pendingItemRepository;
  /**
   * Is this patient on the ED transitions lane (`ed_transitions_7day` preset)?
   * Injected so tests need no DB; the default does the protocol → template
   * preset lookup.
   */
  isEdTransitionsPatient?: (patientId: string) => Promise<boolean>;
  /**
   * Is FEATURE_ED_TRANSITIONS on? Injected for tests, exactly as
   * `recordHeatherAction` takes its `isEnabled`; the default reads the env.
   */
  isEnabled?: () => boolean;
}

/** The preset that owns this tool. Nothing outside it may record coverage. */
export const ED_TRANSITIONS_PRESET_KEY = 'ed_transitions_7day';

/**
 * Default lane check: is the patient on the ED transitions preset?
 *
 * The SMS and public-web tool lists are built GLOBALLY (getPatientFacingAITools
 * takes no patient), so unlike the voice path they cannot narrow the
 * ADVERTISEMENT per patient. The handler is therefore the chokepoint: off-lane,
 * it records nothing and returns a polite tool result, so a WCM study-arm
 * patient texting in an org that flipped the flag can never write a coverage
 * observation. Any lookup failure reads as "off lane" — the conservative answer.
 */
async function defaultIsEdTransitionsPatient(patientId: string): Promise<boolean> {
  try {
    const [{ patientProtocolRepository }, { protocolTemplateRepository }] = await Promise.all([
      import('../../storage/src/repositories/patient-protocol-repository'),
      import('../../storage/src/repositories/protocol-template-repository'),
    ]);
    const protocols = await patientProtocolRepository.findActiveByPatientId(patientId);
    for (const protocol of protocols) {
      if (!protocol.templateId) continue;
      const template = await protocolTemplateRepository.findById(protocol.templateId);
      if ((template?.presetKey || '') === ED_TRANSITIONS_PRESET_KEY) return true;
    }
    return false;
  } catch (error) {
    logger.warn('Failed to resolve the ED transitions lane for a coverage tool call', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function handleCoverageStatus(
  input: {
    patientId: string;
    transcriptId?: string;
    channel: 'voice' | 'sms' | 'web';
    args: string | object;
  },
  deps: CoverageStatusDeps = {}
): Promise<{ recorded: true; matchesRecord: boolean | null } | { error: string }> {
  // FLAG GATE, first statement. The flag was only read downstream (the tool
  // list, the post-call pass), so a stray advertisement on any channel could
  // still reach this handler and write a coverage observation with
  // FEATURE_ED_TRANSITIONS off. Flag off = nothing is written, on any channel,
  // and the model gets a polite result rather than an error so it moves on.
  const enabled = deps.isEnabled ? deps.isEnabled() : isEdTransitionsEnabled();
  if (!enabled) {
    logger.info('Coverage status ignored: FEATURE_ED_TRANSITIONS is off', {
      patientId: input.patientId,
      channel: input.channel,
    });
    return { recorded: true, matchesRecord: null };
  }

  const parsed = validateCoverageStatusArgs(input.args);
  if ('error' in parsed) return parsed;
  if (!input.patientId) return { error: 'Missing patientId for record_coverage_status' };

  // Lane narrowing for the channels that cannot narrow the advertisement.
  // The VOICE path builds its tool list per call and already withholds this
  // tool off-lane (buildRealtimeTools `edTransitionsLane`), so it is not
  // re-checked here — that would add a protocol lookup to every ED call for an
  // answer the caller already had. SMS and public-web share ONE global tool
  // list (getPatientFacingAITools), so for them the handler is the chokepoint:
  // off-lane it records nothing and answers politely rather than erroring, so
  // the model simply moves on.
  if (input.channel === 'sms' || input.channel === 'web') {
    const onLane = await (deps.isEdTransitionsPatient ?? defaultIsEdTransitionsPatient)(
      input.patientId
    );
    if (!onLane) {
      logger.info('Coverage status ignored: patient is not on the ED transitions lane', {
        patientId: input.patientId,
        channel: input.channel,
      });
      return { recorded: true, matchesRecord: null };
    }
  }

  const patients = deps.patientRepository ?? patientRepository;
  const observations = deps.coverageObservationRepository ?? coverageObservationRepository;
  const pendingItems = deps.pendingItemRepository ?? pendingItemRepository;
  const patient = await patients.findById(input.patientId);
  if (!patient) return { error: 'Patient not found' };

  const matchesRecord = comparePayerToRecord(parsed.payerClass, patient.payer);
  const observationSource =
    input.channel === 'sms' ? 'patient_sms' : 'patient_call';

  try {
    await observations.record({
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      source: observationSource,
      payerClass: parsed.payerClass,
      planLabel: parsed.planLabel,
      hasCard: parsed.hasCard,
      changedSinceVisit: parsed.changedSinceVisit,
      detail: parsed.detail,
      matchesRecord,
    });
  } catch (error) {
    logger.error('Failed to record coverage observation', error, {
      patientId: input.patientId,
      channel: input.channel,
    });
    return { error: 'Failed to record coverage status' };
  }

  if (!patient.payer?.trim() && parsed.payerClass !== 'unsure') {
    const payerByClass = {
      commercial: 'commercial',
      medicare: 'Medicare',
      medicaid: 'Medicaid',
      uninsured: 'uninsured',
    } as const;
    try {
      await patients.updatePatient(input.patientId, {
        payer: payerByClass[parsed.payerClass],
        payerConfirmedAt: new Date(),
        payerConfirmedSource: observationSource,
        ...(parsed.planLabel ? { payerPlanLabel: parsed.planLabel } : {}),
      });
    } catch (error) {
      logger.error('Failed to fill missing payer from coverage observation', error, {
        patientId: input.patientId,
        payerClass: parsed.payerClass,
      });
      return { error: 'Coverage was recorded, but the payer record could not be updated' };
    }
  } else if (patient.payer?.trim() && matchesRecord === false) {
    try {
      const existing = await pendingItems.findByPatientIdAndType(
        input.patientId,
        'follow_up_call'
      );
      const hasOpenCoverageItem = existing.some(
        (item) =>
          (item.status === 'pending' || item.status === 'overdue') &&
          item.description.startsWith('[Coverage]')
      );
      if (!hasOpenCoverageItem) {
        const item = await pendingItems.create({
          patientId: input.patientId,
          itemType: 'follow_up_call',
          description: `[Coverage] Patient says ${parsed.payerClass} (${parsed.planLabel ?? 'no plan name given'}), record says ${patient.payer}. Confirm before routing.`,
          status: 'pending',
          source: input.channel === 'sms' ? 'inbound' : 'call',
          resolutionOwner: 'care_team',
          requiresPatientAction: false,
        });
        // heather-action: handoff (coverage_conflict) — ONE exception per open
        // coverage item; the dedupe above is what keeps it to one. This runs
        // inside a call or SMS turn, so the patient WAS told a person would
        // sort the coverage out: promisedToPatientAt is stamped.
        // Fire-and-forget: this runs inside a live voice tool result. The
        // pending item above is the record; the ledger row is bookkeeping and
        // must not spend the tool's latency budget. `logHeatherHandoff`
        // resolves rather than rejecting, so the `void` is safe.
        if (item?.id) {
          void logHeatherHandoff({
            patientId: input.patientId,
            reason: 'coverage_conflict',
            summary:
              'What the patient says about their coverage does not match the payer on record, so routing is on hold until it is confirmed.',
            refType: 'pending_item',
            refId: item.id,
            vars: { payer: patient.payer ?? 'the payer on record', payerClass: parsed.payerClass },
            transcriptId: input.transcriptId ?? null,
            promisedToPatientAt: new Date(),
          });
        }
      }
    } catch (error) {
      logger.error('Failed to raise coverage mismatch pending item', error, {
        patientId: input.patientId,
        payerClass: parsed.payerClass,
        payerOnRecord: patient.payer,
      });
    }
  }

  // heather-action: confirmed — coverage was settled without a conflict, so
  // routing can proceed on it. A mismatch is NOT a confirmation: that branch
  // raised the handoff above instead.
  // Fire-and-forget for the same reason as the handoff above: a live tool
  // result must not wait on the ledger.
  if (matchesRecord !== false && parsed.payerClass !== 'unsure') {
    void logHeatherAction({
      patientId: input.patientId,
      transcriptId: input.transcriptId ?? null,
      kind: 'confirmed',
      summary: `Confirmed the patient's coverage class for routing: ${parsed.payerClass}.`,
      outcome: 'done',
      verification:
        input.channel === 'sms' ? 'patient said so by text' : 'patient said so on the call',
    });
  }

  return { recorded: true, matchesRecord };
}
