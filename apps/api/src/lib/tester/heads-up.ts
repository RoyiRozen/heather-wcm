/**
 * Tester workflow: the heads-up text before a heart failure (HF) call (Dec 16,
 * 2026, plan step B5).
 *
 * On the HF protocol every call day starts with a text ("We'll call you in
 * about 5 minutes ..."). On /try those texts are cancelled with the rest of the
 * schedule, so the tester never got them. Now the first Start press of each HF
 * call sends that day's text to the tester's own phone, then the call follows.
 *
 *   - The words are the protocol's own (the cancelled text row keeps its
 *     template), with the timing changed to "in a moment" because the call
 *     comes right away, and the greeting personalized the way the executor does.
 *   - Gates: the global outreach hold, the per-patient stop, the test patient's
 *     opt-out and any STOP sent from the tester's number. Twilio also refuses a
 *     number that replied STOP.
 *   - One send attempt, bounded; any failure is logged and the call still goes.
 *   - The text is saved as an outbound message on the test patient, so a reply
 *     from the tester's phone (routed to this patient, inbound-caller-resolution)
 *     reads in context.
 *
 * ED runs send nothing: the ED tester flow has no heads-up text.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { personalizeGreeting } from '../../../../../packages/scheduler/src/personalize-greeting';
import type { ScheduledProtocolTouchpoint } from '../../../../../packages/storage/src/schema';

const logger = createLogger('tester-workflow');

/** The longest a heads-up may hold the dial. */
export const TESTER_HEADS_UP_TIMEOUT_MS = 5000;

function snapshotOf(row: Pick<ScheduledProtocolTouchpoint, 'definitionSnapshot'>): Record<string, unknown> {
  const snapshot = row.definitionSnapshot;
  return snapshot && typeof snapshot === 'object' ? (snapshot as Record<string, unknown>) : {};
}

/** The heads-up text row of a call row on the HF protocol (`hf_<tier>_d<N>_call` → `_sms`). */
export function headsUpTemplateFor(
  rows: Array<Pick<ScheduledProtocolTouchpoint, 'id' | 'definitionSnapshot'>>,
  callRow: Pick<ScheduledProtocolTouchpoint, 'definitionSnapshot'>
): string | null {
  const purpose = snapshotOf(callRow).purpose;
  if (typeof purpose !== 'string' || !/^hf_[a-z]+_d\d+(?:pm)?_call$/.test(purpose)) return null;
  const smsPurpose = purpose.replace(/_call$/, '_sms');
  const smsRow = rows.find((row) => snapshotOf(row).purpose === smsPurpose);
  const template = smsRow ? snapshotOf(smsRow).messageTemplate : null;
  return typeof template === 'string' && template.trim() ? template.trim() : null;
}

/**
 * The text the tester gets: the protocol's words, the call "in a moment"
 * instead of "in about 5 minutes" (and no `{callTime}`), the greeting with
 * their first name.
 */
export function testerHeadsUpText(template: string, firstName: string | null | undefined): string {
  const timed = template
    .replace(/in about \d+ minutes(?:, around \{callTime\},)?/g, 'in a moment')
    .replace(/,? around \{callTime\}/g, '')
    .replace(/\{callTime\}/g, 'shortly');
  return personalizeGreeting(timed, firstName);
}

export interface TesterHeadsUpPorts {
  outreachOnHold(): Promise<boolean>;
  /** assertAutomatedContactAllowed for the test patient and the tester's number. */
  contactAllowed(input: { patientId: string; to: string }): Promise<boolean>;
  patientOptedOut(patientId: string): Promise<boolean>;
  phoneOptedOut(phone: string): Promise<boolean>;
  sendSms(input: { to: string; body: string }): Promise<{ sid: string | null }>;
  saveMessage(input: { patientId: string; content: string; twilioSid: string | null }): Promise<unknown>;
}

export type TesterHeadsUpResult =
  | { sent: true }
  | { sent: false; reason: 'outreach_hold' | 'contact_refused' | 'opted_out' | 'send_failed' | 'timeout' };

/** Send one heads-up. Never throws; bounded by `timeoutMs`. */
export async function sendTesterHeadsUp(
  input: { patientId: string; phone: string; text: string; testerSessionId: string },
  ports: TesterHeadsUpPorts,
  timeoutMs = TESTER_HEADS_UP_TIMEOUT_MS
): Promise<TesterHeadsUpResult> {
  const attempt = async (): Promise<TesterHeadsUpResult> => {
    if (await ports.outreachOnHold()) return { sent: false, reason: 'outreach_hold' };
    if (!(await ports.contactAllowed({ patientId: input.patientId, to: input.phone }))) {
      return { sent: false, reason: 'contact_refused' };
    }
    const [patientOut, phoneOut] = await Promise.all([ports.patientOptedOut(input.patientId), ports.phoneOptedOut(input.phone)]);
    if (patientOut || phoneOut) return { sent: false, reason: 'opted_out' };
    let sid: string | null = null;
    try {
      sid = (await ports.sendSms({ to: input.phone, body: input.text })).sid;
    } catch (error) {
      logger.warn('Tester heads-up text not sent; the call still goes', {
        callflowEvent: 'tester.heads_up_failed',
        testerSessionId: input.testerSessionId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return { sent: false, reason: 'send_failed' };
    }
    void Promise.resolve(ports.saveMessage({ patientId: input.patientId, content: input.text, twilioSid: sid })).catch(() => undefined);
    return { sent: true };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TesterHeadsUpResult>((resolve) => {
    timer = setTimeout(() => resolve({ sent: false, reason: 'timeout' }), timeoutMs);
  });
  try {
    const result = await Promise.race([
      attempt().catch((): TesterHeadsUpResult => ({ sent: false, reason: 'send_failed' })),
      timeout,
    ]);
    logger.info(result.sent ? 'Tester heads-up text sent' : 'Tester heads-up text skipped', {
      callflowEvent: result.sent ? 'tester.heads_up_sent' : 'tester.heads_up_skipped',
      testerSessionId: input.testerSessionId,
      patientId: input.patientId,
      ...(result.sent ? {} : { reason: result.reason }),
    });
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The real ports (lazy imports). */
export function realTesterHeadsUpPorts(): TesterHeadsUpPorts {
  return {
    async outreachOnHold() {
      const { isOutreachOnHold } = await import('../../../../../packages/storage/src/lib/outreach-hold');
      return isOutreachOnHold();
    },
    async contactAllowed(input) {
      const { assertAutomatedContactAllowed } = await import('../../../../../packages/storage/src/lib/outbound-dial-target');
      return (await assertAutomatedContactAllowed(input)).allowed;
    },
    async patientOptedOut(patientId) {
      const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
      return Boolean((await patientRepository.findById(patientId))?.optOutAt);
    },
    async phoneOptedOut(phone) {
      const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
      return patientRepository.hasOptedOutPhone(phone);
    },
    async sendSms({ to, body }) {
      const { createSMSClient } = await import('../../../../../packages/transport/src/sms-client');
      const result = await createSMSClient().sendSMS({ to, body });
      return { sid: result.sid ?? null };
    },
    async saveMessage({ patientId, content, twilioSid }) {
      const { messageRepository } = await import('../../../../../packages/storage/src/repositories/message-repository');
      return messageRepository.create({ patientId, direction: 'outbound', content, channel: 'sms', twilioSid, createdAt: new Date() });
    },
  };
}
