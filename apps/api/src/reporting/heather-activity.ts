/**
 * Heather Activity Report — assembly layer (Laura's units, Wave 6).
 *
 * Two products from the same rows:
 *
 *   1. Per-patient activity timeline for a date range: contacts (call records
 *      + per-call notes), findings, escalations with severity / destination /
 *      outcome / verification state, resolutions (verified pending items) and
 *      still-open items. Dashboard-only (behind auth) — this one carries PHI.
 *
 *   2. Weekly org rollup: the Laura-unit numbers, the coverage line ("X/X
 *      enrolled participants received their protocol contacts this week"), and
 *      the best detect → escalate → outpatient → confirm case of the week,
 *      chosen by a completeness heuristic and human-editable before it is
 *      sent. The EMAILED pack is this rollup, de-identified: counts, rates,
 *      initials + short patient id — never a name, DOB or phone.
 *
 * Pure assembly functions are separated from the loaders so the shapes can be
 * unit-tested on seeded rows without a database, and so the PHI rule can be
 * asserted on the rendered payload.
 */

import type {
  CallRecord,
  Escalation,
  PatientCallSummary,
  PendingItem,
} from '../../../../packages/storage/src/db';
import type { StructuredCallSummary } from '../../../../packages/storage/src/types/call-summary';
import { isVerificationWithdrawn, type LauraUnits } from '../metrics/laura-units';
import { CARE_SETTING_TYPE_LABELS } from '../../../../packages/triage/src/disposition-routing';

/* --------------------------------------------------------------------------
 * Per-patient timeline
 * ----------------------------------------------------------------------- */

export type ActivityEventKind =
  | 'contact'
  | 'finding'
  | 'escalation'
  | 'disposition'
  | 'verification'
  | 'resolution'
  | 'open_item';

export interface ActivityEvent {
  at: string;
  kind: ActivityEventKind;
  title: string;
  detail?: string | null;
  severity?: 'emergency' | 'urgent' | 'moderate' | null;
  refId?: string | null;
  meta?: Record<string, unknown>;
}

export interface PatientActivityTimeline {
  patientId: string;
  period: { start: string; end: string };
  counts: {
    contacts: number;
    contactsReached: number;
    findings: number;
    escalations: number;
    resolutions: number;
    openItems: number;
  };
  events: ActivityEvent[];
}

export const NOT_REACHED = new Set(['no-answer', 'no_answer', 'busy', 'failed', 'canceled', 'cancelled', 'voicemail']);

function callReached(record: Pick<CallRecord, 'callStatus'>): boolean {
  return !NOT_REACHED.has(String(record.callStatus ?? '').toLowerCase());
}

export function assemblePatientTimeline(input: {
  patientId: string;
  start: Date;
  end: Date;
  calls: CallRecord[];
  callSummaries: PatientCallSummary[];
  escalations: Escalation[];
  pendingItems: PendingItem[];
}): PatientActivityTimeline {
  const events: ActivityEvent[] = [];
  const inRange = (d: Date | string | null | undefined) =>
    !!d && new Date(d).getTime() >= input.start.getTime() && new Date(d).getTime() < input.end.getTime();

  let contactsReached = 0;
  for (const call of input.calls) {
    if (!inRange(call.createdAt)) continue;
    const reached = callReached(call);
    if (reached) contactsReached += 1;
    events.push({
      at: new Date(call.createdAt).toISOString(),
      kind: 'contact',
      title: reached ? 'Call completed' : `Call not reached (${call.callStatus})`,
      detail: call.duration ? `${Math.round(call.duration / 60)} min` : null,
      refId: call.id,
      meta: { status: call.callStatus, transcriptId: call.transcriptId ?? null },
    });
  }

  let findings = 0;
  for (const note of input.callSummaries) {
    if (!inRange(note.generatedAt)) continue;
    const structured = (note.structured ?? null) as StructuredCallSummary | null;
    const items = structured?.items ?? [];
    findings += items.length;
    events.push({
      at: new Date(note.generatedAt).toISOString(),
      kind: 'finding',
      title: items.length ? `${items.length} finding${items.length === 1 ? '' : 's'} recorded` : 'Call note',
      detail: note.summary,
      refId: note.id,
      meta: {
        items: items.map((i) => ({ topic: i.topic, detail: i.detail, openLoop: i.openLoop })),
        transcriptId: note.sourceTranscriptId ?? null,
      },
    });
  }

  let escalationCount = 0;
  for (const e of input.escalations) {
    if (!inRange(e.createdAt)) continue;
    escalationCount += 1;
    events.push({
      at: new Date(e.createdAt).toISOString(),
      kind: 'escalation',
      title: `${e.level === 'emergency' ? 'Emergency' : e.level === 'urgent' ? 'Urgent' : 'Moderate'} escalation · ${e.promptType}`,
      detail: e.reason,
      severity: e.level,
      refId: e.id,
      meta: {
        status: e.status,
        acknowledgedAt: e.acknowledgedAt ? new Date(e.acknowledgedAt).toISOString() : null,
        recommendedDisposition: e.recommendedDisposition ?? null,
        actualDisposition: e.actualDisposition ?? null,
        dispositionOutcome: e.dispositionOutcome ?? 'pending',
        verificationState: e.verificationState ?? 'none',
      },
    });
    if (e.actualDisposition && e.dispositionSetAt) {
      events.push({
        at: new Date(e.dispositionSetAt).toISOString(),
        kind: 'disposition',
        title: `Routed to ${CARE_SETTING_TYPE_LABELS[e.actualDisposition]}`,
        detail:
          e.recommendedDisposition && e.recommendedDisposition !== e.actualDisposition
            ? `Care team overrode suggestion (${CARE_SETTING_TYPE_LABELS[e.recommendedDisposition]})`
            : e.recommendedDisposition
              ? 'Accepted Heather\'s suggestion'
              : null,
        severity: e.level,
        refId: e.id,
      });
    }
    if (e.dispositionConfirmedAt && e.dispositionOutcome && e.dispositionOutcome !== 'pending') {
      events.push({
        at: new Date(e.dispositionConfirmedAt).toISOString(),
        kind: 'verification',
        title: `Outcome confirmed: ${e.dispositionOutcome.replace(/_/g, ' ')}`,
        detail: e.dispositionConfirmedVia ? `via ${e.dispositionConfirmedVia.replace(/_/g, ' ')}` : null,
        severity: e.level,
        refId: e.id,
        meta: { verificationState: e.verificationState ?? 'none' },
      });
    } else if (
      e.verificationState === 'exception' &&
      e.verificationStateUpdatedAt &&
      !isVerificationWithdrawn(e.verificationAttempts)
    ) {
      events.push({
        at: new Date(e.verificationStateUpdatedAt).toISOString(),
        kind: 'verification',
        title: 'Verification exception — care team follow-up raised',
        severity: e.level,
        refId: e.id,
        meta: { verificationState: 'exception' },
      });
    }
  }

  let resolutions = 0;
  let openItems = 0;
  for (const item of input.pendingItems) {
    if (item.status === 'completed' && item.completedAt && inRange(item.completedAt)) {
      resolutions += 1;
      events.push({
        at: new Date(item.completedAt).toISOString(),
        kind: 'resolution',
        title: `${item.itemType.replace(/_/g, ' ')} closed${item.verifiedAt ? ' · verified' : ''}`,
        detail: item.description,
        refId: item.id,
        meta: {
          resolutionOwner: item.resolutionOwner,
          verifiedAt: item.verifiedAt ? new Date(item.verifiedAt).toISOString() : null,
          verificationMethod: item.verificationMethod ?? null,
          closedBy: item.closedBy ?? null,
        },
      });
    } else if (item.status !== 'completed') {
      openItems += 1;
      events.push({
        at: new Date(item.createdAt).toISOString(),
        kind: 'open_item',
        title: `Open: ${item.itemType.replace(/_/g, ' ')}`,
        detail: item.description,
        refId: item.id,
        meta: { resolutionOwner: item.resolutionOwner, dueDate: item.dueDate ?? null, status: item.status },
      });
    }
  }

  events.sort((a, b) => a.at.localeCompare(b.at));
  return {
    patientId: input.patientId,
    period: { start: input.start.toISOString(), end: input.end.toISOString() },
    counts: {
      contacts: input.calls.filter((c) => inRange(c.createdAt)).length,
      contactsReached,
      findings,
      escalations: escalationCount,
      resolutions,
      openItems,
    },
    events,
  };
}

/* --------------------------------------------------------------------------
 * Weekly rollup + best case
 * ----------------------------------------------------------------------- */

export interface BestCaseCandidate {
  escalation: Escalation;
  /** For the narrative only: initials + short id, never full name/DOB/phone. */
  patientInitials: string;
}

export interface BestCase {
  escalationId: string;
  patientRef: string; // "J.R. · a1b2c3d4"
  score: number;
  narrative: string;
}

const OUTPATIENT = new Set(['pcp_same_day', 'house_visit', 'clinic']);
const LANDED = new Set(['seen_same_day', 'treat_and_release', 'resolved_no_visit']);

/**
 * Completeness score for "detect → escalate → outpatient → confirm":
 *  +1 recommendation existed, +1 care team dispositioned, +2 outpatient
 *  destination, +2 outcome landed, +2 verification confirmed, +1 confirmed via
 *  callback (Heather closed it herself), +1 clinically warranted label,
 *  −3 exception. Ties → most recent.
 */
export function scoreBestCase(e: Escalation): number {
  let score = 0;
  if (e.recommendedDisposition) score += 1;
  if (e.actualDisposition) score += 1;
  if (e.actualDisposition && OUTPATIENT.has(e.actualDisposition)) score += 2;
  if (LANDED.has(e.dispositionOutcome ?? 'pending')) score += 2;
  if (e.verificationState === 'confirmed') score += 2;
  if (e.dispositionConfirmedVia === 'callback') score += 1;
  if (e.clinicallyWarranted === true) score += 1;
  if (e.verificationState === 'exception' && !isVerificationWithdrawn(e.verificationAttempts)) score -= 3;
  return score;
}

export function selectBestCase(candidates: BestCaseCandidate[]): BestCase | null {
  const eligible = candidates.filter((c) => c.escalation.verificationState === 'confirmed' || c.escalation.actualDisposition);
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    const diff = scoreBestCase(b.escalation) - scoreBestCase(a.escalation);
    if (diff !== 0) return diff;
    return new Date(b.escalation.createdAt).getTime() - new Date(a.escalation.createdAt).getTime();
  });
  const top = eligible[0];
  const e = top.escalation;
  const patientRef = `${top.patientInitials} · ${e.patientId.slice(0, 8)}`;
  return { escalationId: e.id, patientRef, score: scoreBestCase(e), narrative: buildCaseNarrative(e, patientRef) };
}

export function buildCaseNarrative(e: Escalation, patientRef: string): string {
  const detected = new Date(e.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
  const level = e.level === 'emergency' ? 'an emergency-level' : e.level === 'urgent' ? 'an urgent' : 'a moderate';
  const parts: string[] = [
    `On ${detected}, Heather detected ${level} concern for participant ${patientRef} (${e.promptType.replace(/-/g, ' ')}) and escalated it to the care team.`,
  ];
  if (e.recommendedDisposition) {
    parts.push(`She suggested ${CARE_SETTING_TYPE_LABELS[e.recommendedDisposition].toLowerCase()}.`);
  }
  if (e.actualDisposition) {
    const same = e.recommendedDisposition === e.actualDisposition;
    parts.push(
      `The care team ${same ? 'accepted the suggestion and routed' : 'routed'} the participant to ${CARE_SETTING_TYPE_LABELS[e.actualDisposition].toLowerCase()}.`
    );
  }
  if (e.dispositionOutcome && e.dispositionOutcome !== 'pending') {
    const via = e.dispositionConfirmedVia === 'callback' ? "Heather's follow-up call confirmed" : 'The care team confirmed';
    parts.push(`${via} the outcome: ${e.dispositionOutcome.replace(/_/g, ' ')}.`);
  }
  if (e.verificationState === 'confirmed') parts.push('The loop was verified closed.');
  return parts.join(' ');
}

export interface WeeklyRollup {
  period: { start: string; end: string; label: string };
  organizationIds: string[] | null;
  lauraUnits: LauraUnits;
  coverageLine: string;
  bestCase: BestCase | null;
  /** True when a human replaced the heuristic narrative before sending. */
  narrativeOverridden: boolean;
}

export function buildCoverageLine(coverage: LauraUnits['coverage']): string {
  if (coverage.withDueContacts === 0) {
    return `${coverage.enrolled} enrolled participant${coverage.enrolled === 1 ? '' : 's'}; no protocol contacts were due this week.`;
  }
  return `${coverage.covered}/${coverage.withDueContacts} enrolled participants with contacts due received their protocol contacts this week${
    coverage.allParticipantsContacted ? ' — every one.' : '.'
  }`;
}

export function assembleWeeklyRollup(input: {
  start: Date;
  end: Date;
  organizationIds: string[] | null;
  lauraUnits: LauraUnits;
  candidates: BestCaseCandidate[];
  narrativeOverride?: string | null;
}): WeeklyRollup {
  const bestCase = selectBestCase(input.candidates);
  const overridden = !!(bestCase && input.narrativeOverride && input.narrativeOverride.trim());
  return {
    period: {
      start: input.start.toISOString(),
      end: input.end.toISOString(),
      label: `${input.start.toLocaleDateString('en-US', { dateStyle: 'medium' })} – ${new Date(input.end.getTime() - 1).toLocaleDateString('en-US', { dateStyle: 'medium' })}`,
    },
    organizationIds: input.organizationIds,
    lauraUnits: input.lauraUnits,
    coverageLine: buildCoverageLine(input.lauraUnits.coverage),
    bestCase: bestCase && overridden ? { ...bestCase, narrative: input.narrativeOverride!.trim() } : bestCase,
    narrativeOverridden: overridden,
  };
}

/* --------------------------------------------------------------------------
 * Rendering (email pack) — de-identified by construction
 * ----------------------------------------------------------------------- */

function pctText(value: number | null): string {
  return value === null ? '—' : `${value}%`;
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function renderEvidencePackText(rollup: WeeklyRollup, orgName: string): string {
  const u = rollup.lauraUnits;
  const lines = [
    `Heather weekly evidence pack — ${orgName}`,
    `Week: ${rollup.period.label}`,
    '',
    rollup.coverageLine,
    '',
    `Appropriate escalations: ${pctText(u.appropriateEscalations.appropriateEscalationRatePct)} (${u.appropriateEscalations.warranted}/${u.appropriateEscalations.labeled} labeled)`,
    `Missed same-day escalations: ${u.missedSameDayEscalations.count} of ${u.missedSameDayEscalations.ofTotal}`,
    `Escalations resolved outpatient: ${u.escalationsResolvedOutpatient.resolvedOutpatient}/${u.escalationsResolvedOutpatient.actionable} (${pctText(u.escalationsResolvedOutpatient.ratePct)}); routed to ED/911: ${u.escalationsResolvedOutpatient.routedToEd}`,
    `Verified closure: ${pctText(u.verifiedClosure.verifiedClosureRatePct)} (${u.verifiedClosure.verified}/${u.verifiedClosure.closed}); median time to closure: ${u.verifiedClosure.medianTimeToClosureHours ?? '—'} h`,
    `Autonomous resolution: ${pctText(u.autonomousResolution.autonomousResolutionRatePct)}; care-team touches avoided: ${u.autonomousResolution.careTeamTouchesAvoided}`,
    `Coverage: ${pctText(u.coverage.coveragePct)}`,
    `Verification loops: ${u.verificationLoop.byState.confirmed} confirmed, ${u.verificationLoop.byState.exception} exceptions, ${u.verificationLoop.byState.confirmation_due} awaiting`,
    '',
    `Diagnostics: ${u.diagnostics.contactAttempts} contact attempts, ${u.diagnostics.contactsCompleted} completed (${pctText(u.diagnostics.contactRatePct)}); protocol completion ${pctText(u.diagnostics.protocolCompletionPct)}`,
    '',
    rollup.bestCase ? `Case of the week (${rollup.bestCase.patientRef}): ${rollup.bestCase.narrative}` : 'Case of the week: no confirmed detect → escalate → outpatient → confirm case this week.',
    '',
    'De-identified rollup — no names, dates of birth or phone numbers are included. Per-participant detail is in the Clinician Dashboard.',
  ];
  return lines.join('\n');
}

export function renderEvidencePackHtml(rollup: WeeklyRollup, orgName: string): string {
  const u = rollup.lauraUnits;
  const stat = (label: string, value: string, sub?: string) =>
    `<td style="padding:12px 14px;border:1px solid #E6E1DC;border-radius:12px;vertical-align:top;font-family:Poppins,Arial,sans-serif">` +
    `<div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#7A7370">${esc(label)}</div>` +
    `<div style="font-size:26px;font-weight:600;color:#4E7BA6;margin-top:2px">${esc(value)}</div>` +
    (sub ? `<div style="font-size:12px;color:#7A7370;margin-top:2px">${esc(sub)}</div>` : '') +
    `</td>`;
  const rows = [
    [
      stat('Appropriate escalations', pctText(u.appropriateEscalations.appropriateEscalationRatePct), `${u.appropriateEscalations.warranted}/${u.appropriateEscalations.labeled} labeled warranted`),
      stat('Missed same-day', String(u.missedSameDayEscalations.count), `of ${u.missedSameDayEscalations.ofTotal} escalations`),
      stat('Resolved outpatient', pctText(u.escalationsResolvedOutpatient.ratePct), `${u.escalationsResolvedOutpatient.resolvedOutpatient}/${u.escalationsResolvedOutpatient.actionable}; ED/911: ${u.escalationsResolvedOutpatient.routedToEd}`),
    ],
    [
      stat('Verified closure', pctText(u.verifiedClosure.verifiedClosureRatePct), `${u.verifiedClosure.verified}/${u.verifiedClosure.closed}; median ${u.verifiedClosure.medianTimeToClosureHours ?? '—'} h`),
      stat('Autonomous resolution', pctText(u.autonomousResolution.autonomousResolutionRatePct), `${u.autonomousResolution.careTeamTouchesAvoided} care-team touches avoided`),
      stat('Coverage', pctText(u.coverage.coveragePct), `${u.coverage.covered}/${u.coverage.withDueContacts} with contacts due`),
    ],
  ];
  return `<!doctype html><html><body style="margin:0;padding:24px;background:linear-gradient(135deg,#ffffff 0%,#AFCFF1 55%,#FDB6AA 100%);font-family:Poppins,Arial,sans-serif;color:#2B2A29">
<div style="max-width:720px;margin:0 auto;background:#fff;border-radius:20px;padding:28px;box-shadow:0 8px 30px rgba(0,0,0,.06)">
  <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#D2553F;font-weight:600">MedComm · Heather weekly evidence pack</div>
  <h1 style="margin:6px 0 2px;font-size:24px;font-weight:600">${esc(orgName)}</h1>
  <div style="color:#7A7370;font-size:14px">Week of ${esc(rollup.period.label)}</div>
  <p style="margin:18px 0 6px;font-size:16px;line-height:1.5">${esc(rollup.coverageLine)}</p>
  <table cellspacing="8" style="width:100%;border-collapse:separate;margin-top:8px"><tr>${rows[0].join('')}</tr><tr>${rows[1].join('')}</tr></table>
  <div style="margin-top:18px;padding:16px;border-radius:14px;background:#F7F4F1">
    <div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#7A7370">Verification loops</div>
    <div style="font-size:14px;margin-top:4px">${u.verificationLoop.byState.confirmed} confirmed · ${u.verificationLoop.byState.exception} exceptions · ${u.verificationLoop.byState.confirmation_due} awaiting confirmation · ${u.verificationLoop.byState.action_window} in action window</div>
  </div>
  <div style="margin-top:18px;padding:16px;border-radius:14px;border:1px solid #E6E1DC">
    <div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#4E8C73;font-weight:600">Case of the week${rollup.bestCase ? ` · ${esc(rollup.bestCase.patientRef)}` : ''}</div>
    <p style="margin:6px 0 0;font-size:14.5px;line-height:1.55">${
      rollup.bestCase ? esc(rollup.bestCase.narrative) : 'No confirmed detect → escalate → outpatient → confirm case this week.'
    }</p>
  </div>
  <div style="margin-top:18px;font-size:12px;color:#7A7370">Diagnostics: ${u.diagnostics.contactAttempts} contact attempts, ${u.diagnostics.contactsCompleted} completed (${pctText(u.diagnostics.contactRatePct)}); protocol completion ${pctText(u.diagnostics.protocolCompletionPct)}.</div>
  <div style="margin-top:14px;font-size:11.5px;color:#7A7370">De-identified rollup — no names, dates of birth or phone numbers are included. Per-participant detail lives in the Clinician Dashboard.</div>
</div></body></html>`;
}

/** Initials for the de-identified case reference ("J.R."); never the name. */
export function initialsOf(firstName?: string | null, lastName?: string | null): string {
  const f = (firstName ?? '').trim().charAt(0).toUpperCase();
  const l = (lastName ?? '').trim().charAt(0).toUpperCase();
  const s = [f, l].filter(Boolean).map((c) => `${c}.`).join('');
  return s || 'Participant';
}
