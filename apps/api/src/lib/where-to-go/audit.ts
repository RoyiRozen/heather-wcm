/**
 * Post-contact number audit (WS-B, 6.2.6, F11, safety invariant 2): after an ED
 * call or ED text reply, scan Heather's words for phone numbers. A number that
 * is not in that contact's numbers block becomes ONE care-team pending item of
 * type `unlisted_number_spoken` with the turn references. The digits live only
 * on that item (the care team needs them); logs carry ids and counts only.
 *
 * Fire-and-forget at both call sites: never throws, never delays call cleanup
 * or the text reply.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { pendingItemRepository } from '../../../../../packages/storage/src/repositories/pending-item-repository';
import { isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import {
  findUnlistedNumbers,
  type UnlistedNumberFinding,
  type WhereToGoLanguage,
} from '../../../../../packages/triage/src/where-to-go';
import { numbersEntriesFor, type EdWhereToGoInputs } from './index';

const logger = createLogger('where-to-go-audit');

export const UNLISTED_NUMBER_ITEM_PREFIX = '[Unlisted number]';

export interface AuditTurn {
  /** Heather's words for one turn. */
  text: string;
  /** "transcript:<id>#<turn index>" or "sms:<message id>". Never the number. */
  turnRef: string;
}

/** Heather's turns from a call history, each with "transcript:<id>#<index>" (index in the history). */
export function assistantTurnsForAudit(
  history: ReadonlyArray<{ role: string; content: unknown }>,
  transcriptRef: string
): AuditTurn[] {
  const out: AuditTurn[] = [];
  history.forEach((turn, index) => {
    if (turn.role === 'assistant' && typeof turn.content === 'string' && turn.content.trim()) {
      out.push({ text: turn.content, turnRef: `transcript:${transcriptRef}#${index}` });
    }
  });
  return out;
}

/** Pure: every finding across the turns, one per distinct number (first turn kept). */
export function findUnlistedNumbersInTurns(
  turns: readonly AuditTurn[],
  inputs: EdWhereToGoInputs,
  language: WhereToGoLanguage,
  channel: 'voice' | 'sms'
): UnlistedNumberFinding[] {
  const allowed = numbersEntriesFor(inputs, language, channel);
  const seen = new Set<string>();
  const out: UnlistedNumberFinding[] = [];
  for (const turn of turns) {
    for (const finding of findUnlistedNumbers(turn.text ?? '', allowed, turn.turnRef)) {
      if (seen.has(finding.digits)) continue;
      seen.add(finding.digits);
      out.push(finding);
    }
  }
  return out;
}

/** "18008000000" -> "1-800-800-0000", "2125550100" -> "212-555-0100", else as is. */
function grouped(digits: string): string {
  if (digits.length === 10) return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  if (digits.length === 11 && digits.startsWith('1')) return `1-${digits.slice(1, 4)}-${digits.slice(4, 7)}-${digits.slice(7)}`;
  return digits;
}

/** The care-team item text (the only place the digits are kept). */
export function unlistedNumberItemDescription(findings: readonly UnlistedNumberFinding[], channel: 'voice' | 'sms'): string {
  const where = channel === 'voice' ? 'on a call' : 'in a text reply';
  const list = findings.map((f) => `${grouped(f.digits)} (${f.turnRef})`).join('; ');
  return `${UNLISTED_NUMBER_ITEM_PREFIX} Heather said a phone number ${where} that is not on this patient's list of numbers she may give: ${list}. Please check what the patient was told and give them the right number if needed.`;
}

export interface AuditDeps {
  createPendingItem?: (row: Parameters<typeof pendingItemRepository.create>[0]) => Promise<unknown>;
}

/**
 * Scan and record. Returns the findings (for the text path, which also replaces
 * the reply). Never throws; switch off = no scan.
 */
export async function auditUnlistedNumbers(
  input: {
    patientId: string | null | undefined;
    channel: 'voice' | 'sms';
    turns: readonly AuditTurn[];
    inputs: EdWhereToGoInputs | undefined;
    language: WhereToGoLanguage;
  },
  deps: AuditDeps = {}
): Promise<UnlistedNumberFinding[]> {
  if (!isEdWhereToGoEnabled() || !input.inputs || !input.patientId) return [];
  let findings: UnlistedNumberFinding[] = [];
  try {
    findings = findUnlistedNumbersInTurns(input.turns, input.inputs, input.language, input.channel);
    if (findings.length === 0) return [];
    logger.warn('Heather said a phone number that is not in the numbers block', {
      callflowEvent: 'ed.where_to_go.unlisted_number',
      patientId: input.patientId,
      channel: input.channel,
      count: findings.length,
      turnRefs: findings.map((f) => f.turnRef),
    });
    const create = deps.createPendingItem ?? ((row) => pendingItemRepository.create(row));
    await create({
      patientId: input.patientId,
      itemType: 'unlisted_number_spoken',
      description: unlistedNumberItemDescription(findings, input.channel),
      resolutionOwner: 'care_team',
      requiresPatientAction: false,
      source: input.channel === 'voice' ? 'call' : 'inbound',
    });
  } catch (error) {
    logger.warn('Number audit could not record its care-team item', {
      callflowEvent: 'ed.where_to_go.unlisted_number_record_failed',
      patientId: input.patientId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return findings;
}
