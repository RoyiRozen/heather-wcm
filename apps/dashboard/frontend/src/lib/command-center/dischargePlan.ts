/**
 * The Discharge plan card's pure halves (close the loop, C7.1): grouping and
 * ordering, pill colors from the warm status palette, and times in the
 * patient's local zone. No DOM.
 */
import type { CareLoopKind, DischargePlanLoop, EvidencePill } from '../../api/care-loops';

export type PlanGroup = DischargePlanLoop['group'];

export const GROUP_ORDER: PlanGroup[] = ['needs_you', 'in_progress', 'done'];

export const GROUP_LABEL: Record<PlanGroup, string> = {
  needs_you: 'Needs you',
  in_progress: 'In progress',
  done: 'Done',
};

/** Warm brand status palette (CLAUDE.md): Coral for "needs you", sand for in progress, sage for done. */
export const GROUP_TONE: Record<PlanGroup, { color: string; bg: string }> = {
  needs_you: { color: '#D2553F', bg: '#FBE7E0' },
  in_progress: { color: '#B57A43', bg: '#F8EADB' },
  done: { color: '#4E8C73', bg: '#E5F0EA' },
};

export const KIND_LABEL: Record<CareLoopKind, string> = {
  followup_visit: 'Follow-up visit',
  prescription_fill: 'Prescription',
  prior_auth: 'Prior authorization',
  referral_received: 'Referral',
  dme_delivery: 'Equipment',
  home_health_start: 'Home health',
  pending_result: 'Pending result',
  records_to_pcp: 'Records to PCP',
  coverage_active: 'Coverage',
  transport: 'Transport',
  instructions_understood: 'Instructions',
};

export const HANDOFF_REASON_LABEL: Record<string, string> = {
  unreachable_after_ladder: 'Not reached after every attempt',
  booking_failed: 'Booking did not go through',
  no_destination_configured: 'No one set up to call',
  prior_auth_denied: 'Prior authorization denied',
  payer_overdue: 'No payer decision in time',
  loop_overdue: 'Past due',
  ehr_data_conflict: 'Chart and findings disagree',
  coverage_conflict: 'Coverage conflict',
  medication_access_barrier: 'Medicine access barrier',
  patient_declined_help: 'Patient will handle it',
  patient_asked_for_human: 'Patient asked for a person',
};

/**
 * Neutral Sky for sources; the patient's own word is a softer neutral so it is
 * never read as independent evidence. Lavender (below) marks a test/mock source.
 */
export function evidenceTone(pill: EvidencePill): { color: string; bg: string } {
  if (pill === 'Patient said') return { color: 'var(--cc-ink-soft)', bg: 'var(--cc-light-gray)' };
  return { color: '#4E7BA6', bg: 'var(--cc-sky-bg)' };
}
export const TEST_SOURCE_TONE = { color: 'var(--cc-lavender-deep)', bg: 'var(--cc-lavender-bg)' };

export function groupLoops(loops: DischargePlanLoop[]): Array<{ group: PlanGroup; loops: DischargePlanLoop[] }> {
  return GROUP_ORDER.map((group) => ({
    group,
    loops: loops
      .filter((l) => l.group === group)
      .sort((a, b) => {
        if (group === 'done') return (b.closedAt ?? '').localeCompare(a.closedAt ?? '');
        // Proposals awaiting a tap before handoffs; then the soonest next check.
        const rank = (l: DischargePlanLoop) => (l.proposal?.state === 'awaiting_approval' ? 0 : l.status === 'handed_off' ? 1 : 2);
        return rank(a) - rank(b) || (a.nextCheckAt ?? '9').localeCompare(b.nextCheckAt ?? '9');
      }),
  })).filter((g) => g.loops.length > 0);
}

/** "Tue, Oct 6, 3:00 PM EDT" in the patient's zone; "Not recorded" when missing. */
export function formatPatientTime(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return 'Not recorded';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not recorded';
  try {
    return d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short' });
  } catch {
    return d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
}

export function needsYouCount(loops: DischargePlanLoop[]): number {
  return loops.filter((l) => l.group === 'needs_you').length;
}
