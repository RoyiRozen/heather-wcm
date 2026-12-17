/**
 * The daily receipt text (close the loop, C6.3; FEATURE_CARE_LOOPS).
 *
 * One plain text a day, only when Heather finished something for the patient:
 * loops closed on verified evidence (not the patient's own report, not a
 * care-team close, except a reviewed pending result) that no receipt has
 * covered yet. Rides the every-minute pass (cron protocol-executor + the
 * in-process interval), so both runners may see the same patient:
 *
 *   claim  — CAS on the anchor loop's version sets details.receipt = claimed;
 *            the loser of the race moves on (one text per patient per pass)
 *   day    — no second receipt on the patient's local day; closes after the
 *            day's receipt wait for tomorrow's
 *   window — patient-local 08:00–20:00 (the follow-up loop's send window);
 *            outside it, or during the outreach hold, we WAIT, never skip
 *   skip   — opted out, no phone, off the lane, demo guard: recorded on the
 *            loops (details.receipt = skipped + reason) and never retried
 *
 * The text goes through the SMS client after assertAutomatedContactAllowed,
 * lands in `messages`, and is logged as a 'texted' care-loop action. A send
 * failure releases the claim; after three failures the loops are skipped.
 * Never throws.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { CareLoop, Patient } from '../../../../../packages/storage/src/schema';
import { localDayKey } from '../../../../../packages/storage/src/lib/local-time';
import { renderPatientReceiptText } from '../../../../../packages/triage/src/care-loop-agenda';
import { toAgendaLoop } from '../../../../../packages/triage/src/care-loop-tools';
import { insideSendWindow } from '../../../../../packages/triage/src/appointment-followup-plan';

const logger = createLogger('care-loop-receipt');

const LOOKBACK_HOURS = 72;
const MAX_SEND_FAILURES = 3;

type ReceiptState = { at: string; status: 'claimed' | 'sent' | 'skipped' | 'failed'; reason?: string; failures?: number };

export interface ReceiptDeps {
  isFlagOn(): boolean;
  isOutreachOnHold(): Promise<boolean>;
  listClosedSince(since: Date): Promise<CareLoop[]>;
  listPatientLoops(patientId: string): Promise<CareLoop[]>;
  isOnLane(patientId: string): Promise<boolean>;
  getPatient(patientId: string): Promise<Pick<Patient, 'id' | 'firstName' | 'phone' | 'language' | 'optOutAt' | 'organizationId'> | undefined>;
  timeZoneFor(patientId: string): Promise<string>;
  contactAllowed(patient: { id: string; organizationId: string | null; phone: string }): Promise<{ allowed: boolean; reason?: string }>;
  /** CAS write of details.receipt; false when the loop moved (another runner). */
  setReceipt(loop: CareLoop, receipt: ReceiptState | null): Promise<boolean>;
  sendSms(to: string, body: string): Promise<void>;
  saveMessage(patientId: string, body: string, at: Date): Promise<void>;
  logTexted(patientId: string, loopId: string, at: Date, summary: string): Promise<void>;
}

export interface ReceiptSummary {
  ran: boolean;
  held: boolean;
  patients: number;
  sent: number;
  waiting: number;
  skipped: Record<string, number>;
  failed: number;
}

function receiptOf(loop: CareLoop): ReceiptState | null {
  return (loop.details?.receipt as ReceiptState | null | undefined) ?? null;
}

/** Heather's own verified work — the same rule renderPatientReceiptText applies. */
export function isReceiptEligible(loop: CareLoop): boolean {
  if (loop.status !== 'closed_verified') return false;
  if (loop.closure?.verifiedBy === 'care_team' && loop.kind !== 'pending_result') return false;
  const r = receiptOf(loop);
  return !r || r.status === 'failed' || r.status === 'claimed';
}

export async function sendCareLoopReceipts(input: { now?: Date } = {}, depsOverride: Partial<ReceiptDeps> = {}): Promise<ReceiptSummary> {
  const summary: ReceiptSummary = { ran: false, held: false, patients: 0, sent: 0, waiting: 0, skipped: {}, failed: 0 };
  const now = input.now ?? new Date();
  try {
    const deps = { ...(await defaultReceiptDeps()), ...depsOverride } as ReceiptDeps;
    if (!deps.isFlagOn()) return summary;
    summary.ran = true;
    if (await deps.isOutreachOnHold().catch(() => false)) {
      summary.held = true;
      return summary;
    }
    const closed = (await deps.listClosedSince(new Date(now.getTime() - LOOKBACK_HOURS * 3_600_000))).filter(isReceiptEligible);
    const byPatient = new Map<string, CareLoop[]>();
    for (const loop of closed) byPatient.set(loop.patientId, [...(byPatient.get(loop.patientId) ?? []), loop]);

    for (const [patientId, loops] of byPatient) {
      summary.patients += 1;
      const outcome = await receiptForPatient(patientId, loops, now, deps);
      if (outcome.type === 'sent') summary.sent += 1;
      else if (outcome.type === 'wait') summary.waiting += 1;
      else if (outcome.type === 'failed') summary.failed += 1;
      else summary.skipped[outcome.reason] = (summary.skipped[outcome.reason] ?? 0) + 1;
    }
    if (summary.sent || summary.failed || Object.keys(summary.skipped).length) {
      logger.info('Care-loop receipts pass', { ...summary });
    }
  } catch (error) {
    logger.error('Care-loop receipt pass failed', error);
  }
  return summary;
}

type PatientOutcome = { type: 'sent' } | { type: 'wait'; reason: string } | { type: 'skipped'; reason: string } | { type: 'failed' };

async function skipAll(deps: ReceiptDeps, loops: CareLoop[], reason: string, now: Date): Promise<PatientOutcome> {
  for (const loop of loops) await deps.setReceipt(loop, { at: now.toISOString(), status: 'skipped', reason });
  return { type: 'skipped', reason };
}

async function receiptForPatient(patientId: string, loops: CareLoop[], now: Date, deps: ReceiptDeps): Promise<PatientOutcome> {
  if (!(await deps.isOnLane(patientId))) return skipAll(deps, loops, 'not_on_lane', now);
  const patient = await deps.getPatient(patientId);
  if (!patient) return skipAll(deps, loops, 'no_patient', now);
  if (patient.optOutAt) return skipAll(deps, loops, 'opted_out', now);
  if (!patient.phone) return skipAll(deps, loops, 'no_phone', now);

  const timeZone = await deps.timeZoneFor(patientId);
  if (!insideSendWindow(now, timeZone)) return { type: 'wait', reason: 'outside_window' };

  // One receipt per patient-local day.
  const today = localDayKey(now, timeZone);
  const sentToday = (await deps.listPatientLoops(patientId)).some((l) => {
    const r = receiptOf(l);
    return r?.status === 'sent' && localDayKey(new Date(r.at), timeZone) === today;
  });
  if (sentToday) return { type: 'wait', reason: 'already_sent_today' };

  const language = (patient.language ?? 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
  const body = renderPatientReceiptText(loops.map(toAgendaLoop), language, { firstName: patient.firstName, timeZone });
  if (!body) return skipAll(deps, loops, 'not_news', now);

  const guard = await deps.contactAllowed({ id: patient.id, organizationId: patient.organizationId, phone: patient.phone });
  if (!guard.allowed) return skipAll(deps, loops, guard.reason ?? 'contact_not_allowed', now);

  // The claim: CAS on the anchor loop. A stale claim (a runner died mid-send)
  // is older than an hour and may be taken over.
  const anchor = loops[0];
  const prior = receiptOf(anchor);
  if (prior?.status === 'claimed' && now.getTime() - new Date(prior.at).getTime() < 3_600_000) return { type: 'wait', reason: 'claimed_elsewhere' };
  const failures = prior?.status === 'failed' ? prior.failures ?? 1 : 0;
  if (!(await deps.setReceipt(anchor, { at: now.toISOString(), status: 'claimed', ...(failures ? { failures } : {}) }))) {
    return { type: 'wait', reason: 'claimed_elsewhere' };
  }

  try {
    await deps.sendSms(patient.phone, body);
  } catch (error) {
    const next = failures + 1;
    logger.error('Care-loop receipt text failed', error, { patientId, failures: next });
    const fresh = (await deps.listPatientLoops(patientId)).find((l) => l.id === anchor.id) ?? anchor;
    if (next >= MAX_SEND_FAILURES) {
      await deps.setReceipt(fresh, { at: now.toISOString(), status: 'skipped', reason: 'send_failed' });
      for (const loop of loops.slice(1)) await deps.setReceipt(loop, { at: now.toISOString(), status: 'skipped', reason: 'send_failed' });
    } else {
      await deps.setReceipt(fresh, { at: now.toISOString(), status: 'failed', failures: next });
    }
    return { type: 'failed' };
  }

  const fresh = await deps.listPatientLoops(patientId);
  for (const loop of loops) {
    const current = fresh.find((l) => l.id === loop.id) ?? loop;
    await deps.setReceipt(current, { at: now.toISOString(), status: 'sent' });
  }
  await deps.saveMessage(patient.id, body, now).catch((error) => logger.error('Failed to persist the receipt text', error, { patientId }));
  const count = loops.length;
  await deps.logTexted(patient.id, anchor.id, now, `Texted the patient a receipt: ${count} ${count === 1 ? 'item' : 'items'} done.`).catch(() => undefined);
  logger.info('Care-loop receipt sent', { callflowEvent: 'care_loop.receipt_sent', patientId, loops: count });
  return { type: 'sent' };
}

async function defaultReceiptDeps(): Promise<ReceiptDeps> {
  const [lane, { careLoopRepository }, { patientRepository }, { messageRepository }, hold, dial, state, sites, { callRubricRepository }] = await Promise.all([
    import('../../../../../packages/storage/src/lib/care-loops-lane'),
    import('../../../../../packages/storage/src/repositories/care-loop-repository'),
    import('../../../../../packages/storage/src/repositories/patient-repository'),
    import('../../../../../packages/storage/src/repositories/message-repository'),
    import('../../../../../packages/storage/src/lib/outreach-hold'),
    import('../../../../../packages/storage/src/lib/outbound-dial-target'),
    import('../../../../../packages/triage/src/care-loop-state'),
    import('../../../../../packages/triage/src/heather-action-sites'),
    import('../../../../../packages/storage/src/repositories/call-rubric-repository'),
  ]);
  const { DEFAULT_PATIENT_TIMEZONE } = await import('../../../../../packages/storage/src/lib/local-time');
  return {
    isFlagOn: () => lane.isCareLoopsFlagOn(),
    isOutreachOnHold: () => hold.isOutreachOnHold(),
    listClosedSince: (since) => careLoopRepository.listClosedVerifiedSince(since),
    listPatientLoops: (id) => careLoopRepository.listByPatient(id),
    isOnLane: (id) => lane.isCareLoopsLanePatient(id),
    getPatient: (id) => patientRepository.findById(id),
    timeZoneFor: async (id) => {
      try {
        return (await callRubricRepository.findByPatientId(id))?.timezone || DEFAULT_PATIENT_TIMEZONE;
      } catch {
        return DEFAULT_PATIENT_TIMEZONE;
      }
    },
    contactAllowed: (p) => dial.assertAutomatedContactAllowed({ patientId: p.id, organizationId: p.organizationId, to: p.phone }),
    setReceipt: async (loop, receipt) => {
      const result = await state.updateLoopDetails({ loopId: loop.id, patch: { receipt }, expectedVersion: loop.version });
      return result.ok;
    },
    sendSms: async (to, body) => {
      const { createSMSClient } = await import('../../../../../packages/transport/src/sms-client');
      // demo-guard: n/a injectable sender seam — assertAutomatedContactAllowed runs in receiptForPatient before this.
      await createSMSClient().sendSMSWithRetry({ to, body });
    },
    saveMessage: async (patientId, body, at) => {
      await messageRepository.create({ patientId, direction: 'outbound', content: body, channel: 'sms', createdAt: at });
    },
    logTexted: async (patientId, loopId, at, summary) => {
      await sites.logCareLoopAction({ patientId, loopId, at, kind: 'texted', summary, outcome: 'done' });
    },
  };
}
