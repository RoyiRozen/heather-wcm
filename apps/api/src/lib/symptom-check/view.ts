/**
 * The patient profile's symptom check chip (sibling Wave 6.3). Pure: the
 * route reads the rows, this builds what the care team sees. Fixed words only
 * (the family's name, a fixed status label, counts and times); never the
 * patient's words, the answers or the rule ids.
 *
 *   - open: "Checking: chest pain, question 2 of up to 7" while a check asks;
 *   - recent: the last decided or unresolved checks, a GREEN shown as
 *     "Noted, no alert".
 */
import type { SymptomCheckRow } from '../../../../../packages/triage/src/symptom-check/store';
import type { SymptomCheckConfig, SymptomChannel, SymptomFamily } from '../../../../../packages/triage/src/symptom-check/types';

export const RECENT_DAYS = 7;
export const RECENT_LIMIT = 5;

export type ChipChannel = 'call' | 'text' | 'web';

export interface OpenCheckView {
  checkId: string;
  family: string;
  familyLabel: string;
  /** The question being asked now (1-based). */
  question: number;
  /** The family's question budget on this channel (the most it can ask). */
  upTo: number;
  channel: ChipChannel;
  /** 'identity': the screen is done and the call is confirming who it is speaking with. */
  waitingOn: 'patient' | 'identity';
  startedAt: string;
  /** The words on the chip (fixed). */
  label: string;
}

export type RecentOutcome = 'noted' | 'same_day' | 'emergency' | 'no_answer' | 'undeliverable';

export interface RecentCheckView {
  checkId: string;
  family: string;
  familyLabel: string;
  outcome: RecentOutcome;
  /** The words in the pill (fixed). */
  label: string;
  /** An alert row exists for it. */
  alerted: boolean;
  channel: ChipChannel;
  at: string;
}

export interface SymptomCheckChipView {
  patientId: string;
  open: OpenCheckView | null;
  recent: RecentCheckView[];
}

const CHANNEL: Record<string, ChipChannel> = { voice: 'call', sms: 'text', web: 'web' };

function familyLabel(config: SymptomCheckConfig | null, family: string): string {
  if (family === 'floor') return 'an emergency sign';
  const f = config?.families[family as SymptomFamily];
  return f ? f.name.en : 'a symptom';
}

function budgetFor(config: SymptomCheckConfig | null, family: string, channel: string): number {
  const f = config?.families[family as SymptomFamily];
  if (!f) return 0;
  const b = f.budget[channel as SymptomChannel];
  return typeof b === 'number' ? b : f.budget.voice;
}

const iso = (d: Date | string | null | undefined): string => new Date(d ?? 0).toISOString();

function recentFor(config: SymptomCheckConfig | null, row: SymptomCheckRow): RecentCheckView | null {
  const base = {
    checkId: row.id,
    family: row.family,
    familyLabel: familyLabel(config, row.family),
    alerted: Boolean(row.escalationId),
    channel: CHANNEL[row.channel] ?? 'call',
  };
  if (row.status === 'decided') {
    const at = iso(row.decidedAt ?? row.updatedAt);
    if (row.decision === 'green') return { ...base, outcome: 'noted', label: 'Noted, no alert', at };
    if (row.decision === 'yellow') {
      const emergency = row.escalationLevel === 'emergency';
      return {
        ...base,
        outcome: emergency ? 'emergency' : 'same_day',
        label: emergency ? (base.alerted ? 'Emergency alert sent' : 'Emergency alert pending') : base.alerted ? 'Same-day alert sent' : 'Same-day alert pending',
        at,
      };
    }
    if (row.decision === 'red') return { ...base, outcome: 'emergency', label: base.alerted ? 'Emergency alert sent' : 'Emergency alert pending', at };
    return null;
  }
  if (row.status === 'unresolved') {
    const at = iso(row.updatedAt);
    if (row.unresolvedReason === 'undeliverable') {
      return { ...base, outcome: 'undeliverable', label: base.alerted ? 'Could not reach them, alert sent' : 'Could not reach them, alert pending', at };
    }
    return { ...base, outcome: 'no_answer', label: base.alerted ? 'No answer, alert sent' : 'No answer, alert pending', at };
  }
  return null;
}

/** The chip for one patient's rows (newest first, as the repository returns them). */
export function buildSymptomCheckView(
  patientId: string,
  rows: readonly SymptomCheckRow[],
  config: SymptomCheckConfig | null,
  now: Date
): SymptomCheckChipView {
  const asking = rows.find((r) => r.status === 'asking') ?? null;
  const openBase: Omit<OpenCheckView, 'label'> | null = asking
    ? {
        checkId: asking.id,
        family: asking.family,
        familyLabel: familyLabel(config, asking.family),
        question: Math.max(1, asking.questionsAsked ?? 0),
        upTo: budgetFor(config, asking.family, asking.channel),
        channel: CHANNEL[asking.channel] ?? 'call',
        // Every answer to the pending question is in, and it still asks: the call is confirming identity.
        waitingOn:
          asking.pendingQuestion &&
          config?.families[asking.family as SymptomFamily]?.questions[asking.pendingQuestion]?.fills.every((v) => (asking.answers ?? {})[v] !== undefined)
            ? 'identity'
            : 'patient',
        startedAt: iso(asking.createdAt),
      }
    : null;
  const open: OpenCheckView | null = openBase ? { ...openBase, label: openCheckLabel(openBase) } : null;
  const since = now.getTime() - RECENT_DAYS * 86_400_000;
  const recent = rows
    .filter((r) => r.id !== asking?.id)
    .map((r) => recentFor(config, r))
    .filter((r): r is RecentCheckView => r !== null && new Date(r.at).getTime() >= since)
    .slice(0, RECENT_LIMIT);
  return { patientId, open, recent };
}

/** "Checking: chest pain, question 2 of up to 7" (no dashes). */
export function openCheckLabel(open: Omit<OpenCheckView, 'label'>): string {
  if (open.waitingOn === 'identity') return `Checking: ${open.familyLabel}, confirming who is on the call`;
  return open.upTo > 0
    ? `Checking: ${open.familyLabel}, question ${open.question} of up to ${open.upTo}`
    : `Checking: ${open.familyLabel}, question ${open.question}`;
}
