/**
 * Templated care-team text and call facts for the loop worker (close the loop,
 * C5.2). Pure. Every sentence here lands in heather_actions, whose writer
 * refuses names, phone numbers and DOB-shaped text, so the templates carry only
 * loop labels (places, items, visit labels) — never a patient identifier.
 */
import type { CareLoop } from '../../../../../packages/storage/src/schema';
import type { CareLoopProposalAction } from '../../../../../packages/triage/src/heather-actions';
import { CARE_LOOP_KIND_SPECS, renderLoopTemplate } from '../../../../../packages/triage/src/care-loop-kinds';
import type { LoopStep } from '../../../../../packages/triage/src/care-loop-ladder';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../../packages/storage/src/lib/local-time';

type Labels = { label?: string; place?: string; item?: string; specialty?: string };

function labelsOf(loop: Pick<CareLoop, 'details' | 'titleParams'>): Labels {
  return { ...(loop.titleParams ?? {}), ...((loop.details?.labels as Labels | undefined) ?? {}) };
}

/** Care-team title of a loop, e.g. "Fill atorvastatin". */
export function loopTitle(loop: Pick<CareLoop, 'kind' | 'details' | 'titleParams'>): string {
  return renderLoopTemplate(CARE_LOOP_KIND_SPECS[loop.kind].titles.en.title, labelsOf(loop), 'en');
}

export function proposalSummary(action: CareLoopProposalAction, loop: Pick<CareLoop, 'kind' | 'details' | 'titleParams'>): string {
  const l = labelsOf(loop);
  switch (action) {
    case 'pa_submit':
      return `Send the prior authorization for the ${l.label ?? 'order'} to ${l.place ?? 'the payer'}.`;
    case 'ride_booking':
      return `Book a ride to the ${l.label ?? 'follow-up'} visit.`;
    case 'records_send':
      return `Send the hospital summary to ${l.place ?? 'the PCP office'}.`;
    case 'referral_resend':
      return `Resend the referral to ${l.place ?? 'the office'}.`;
    case 'result_reviewed':
      return `The ${l.label ?? 'test'} result is final. Review it and mark it reviewed.`;
  }
}

const VERIFIED_BY_LABEL: Record<string, string> = {
  ehr: 'the chart',
  payer: 'the payer',
  third_party_call: 'a call',
  care_team: 'the care team',
  teach_back: 'teach-back',
  patient_report: 'the patient',
};

export function closeSummary(step: Extract<LoopStep, { type: 'close' }>, loop: Pick<CareLoop, 'kind' | 'details' | 'titleParams'>): string {
  const how = VERIFIED_BY_LABEL[step.verifiedBy] ?? 'evidence';
  return step.verifiedBy === 'patient_report'
    ? `${loopTitle(loop)}: done, as the patient reported.`
    : `${loopTitle(loop)}: done, confirmed by ${how}.`;
}

export function handoffSummary(step: Extract<LoopStep, { type: 'handoff' }>, loop: Pick<CareLoop, 'kind' | 'details' | 'titleParams'>): string {
  return `${loopTitle(loop)} needs a person${step.outcome ? `: ${step.outcome}` : ''}.`;
}

function dateLabel(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: DEFAULT_PATIENT_TIMEZONE });
}

export interface CallFactsContext {
  facilityLabel: string | null;
  dischargeAt: string | null;
  appointmentAt: string | null;
  rideLine?: { label: string } | null;
  targetVisitPlace?: string | null;
}

/**
 * The facts stored on a coordinator_appointment_requests row for one errand —
 * exactly what buildThirdPartyBrief reads back (first name and phone come from
 * the patient row at placement). Returns null when a required fact is missing,
 * so no call is placed with a half-empty brief.
 */
export function callFactsFor(
  step: Extract<LoopStep, { type: 'third_party_call' }>,
  loop: Pick<CareLoop, 'kind' | 'details' | 'titleParams' | 'dueBy'>,
  ctx: CallFactsContext
): Record<string, unknown> | null {
  const l = labelsOf(loop);
  const base = { purpose: step.purpose };
  switch (step.callKind) {
    case 'booking':
      return base;
    case 'pharmacy':
      return l.item && l.place ? { ...base, prescriptionName: l.item, pharmacyName: l.place } : null;
    case 'referral_status':
      return l.place && ctx.facilityLabel
        ? {
            ...base,
            officeName: l.place,
            referralFrom: ctx.facilityLabel,
            ...(l.specialty ? { specialtyLabel: l.specialty } : {}),
            ...(loop.dueBy ? { requestedWindow: `by ${dateLabel(loop.dueBy.toISOString())}` } : {}),
            ...(step.purpose === 'attendance' && ctx.appointmentAt ? { appointmentLabel: dateLabel(ctx.appointmentAt) } : {}),
          }
        : null;
    case 'dme':
      return l.place && l.item ? { ...base, supplierName: l.place, itemLabel: l.item } : null;
    case 'home_health': {
      const soc = (loop.details?.homeHealth as { startOfCareDate?: string } | undefined)?.startOfCareDate;
      return l.place
        ? {
            ...base,
            agencyName: l.place,
            serviceLabel: l.label ?? 'home nurse visits',
            ...(ctx.dischargeAt ? { dischargeDateLabel: dateLabel(ctx.dischargeAt) } : {}),
            ...(soc ? { startOfCareLabel: dateLabel(`${soc}T12:00:00Z`) } : {}),
          }
        : null;
    }
    case 'records':
      return l.place && ctx.facilityLabel
        ? { ...base, officeName: l.place, facilityLabel: ctx.facilityLabel, ...(ctx.dischargeAt ? { dischargeDateLabel: dateLabel(ctx.dischargeAt) } : {}) }
        : null;
    case 'transport':
      return ctx.rideLine && ctx.targetVisitPlace && ctx.appointmentAt
        ? {
            ...base,
            serviceName: ctx.rideLine.label,
            destinationAddress: ctx.targetVisitPlace,
            timeWindow: `${dateLabel(ctx.appointmentAt)}, arriving before ${new Date(ctx.appointmentAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: DEFAULT_PATIENT_TIMEZONE })}`,
          }
        : null;
    default:
      return null;
  }
}
