/**
 * In-call texting: the side effects (2026-11-22). Pure rules in
 * packages/triage/src/in-call-text/.
 *
 * startInCallTextForCall decides, once per phone call, whether the call gets
 * the send_text_message tool, and finds the phone the patient is on from
 * Twilio's own record of the call (never the patient row: a /try tester's row
 * holds a placeholder number). Order: switch → wcm-pilot runtime → call sid →
 * not a caregiver-primary call → patient → org on the list → a real phone on
 * the line. Any doubt = no tool, and the call is exactly today's.
 *
 * InCallTextSession.handle sends one text per tool call. Order: identity →
 * duplicate → per-call cap → the text's own checks → opted out → "no texts"
 * (both re-read now, so a "please don't text me" earlier in this call counts)
 * → the contact hook → ONE Twilio attempt (never the retrying sender: a send
 * that went through but timed out would go out twice) → the patient's text
 * thread. Never throws. Logs ids, counts and reason codes only, never the
 * text or a phone number.
 *
 * Not checked on purpose: the global outreach hold and the patient-local send
 * window. This is a reply to the patient's own request on a live call, like a
 * reply to a patient who texts in (which the hold and the per-patient stop
 * also never block).
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import {
  IN_CALL_TEXT_MAX_PER_CALL,
  IN_CALL_TEXT_SEND_TIMEOUT_MS,
  inCallTextOrgSlugs,
  isInCallTextEnabled,
} from '../../../../../packages/triage/src/in-call-text/settings';
import {
  IN_CALL_TEXT_REFUSAL_GUIDANCE,
  IN_CALL_TEXT_SENT_GUIDANCE,
  prepareInCallText,
  type InCallTextLanguage,
} from '../../../../../packages/triage/src/in-call-text/core';
import { patientAllowsTexts } from '../../../../../packages/triage/src/ed-pilot/safety-texts';
import { isWcmPilotRuntime } from '../pilot-runtime';

const logger = createLogger('in-call-text');

export interface InCallTextPatient {
  id: string;
  organizationId: string | null;
  optOutAt: Date | string | null;
  caseContext: unknown;
  language?: string | null;
}

export interface InCallTextPorts {
  findPatient(patientId: string): Promise<InCallTextPatient | null>;
  orgSlug(organizationId: string): Promise<string | null>;
  callLine(callSid: string): Promise<{ direction: string | null; to: string | null; from: string | null }>;
  /** The contact hook (safety-path form: a reply to the patient's own request). */
  contactAllowed(input: { patientId: string; organizationId: string | null; to: string }): Promise<{ allowed: boolean; reason?: string }>;
  sendSms(input: { to: string; body: string }): Promise<{ sid: string | null }>;
  saveMessage(input: { patientId: string; content: string; twilioSid: string | null }): Promise<{ id: string } | null>;
  isWcmPilotRuntime(): boolean;
}

export type InCallTextResult =
  | { ok: true; status: 'sent'; alreadySent?: true; message: string }
  | { ok: false; status: 'not_sent'; reason: string; message: string };

export type InCallTextInactiveReason =
  | 'switch_off'
  | 'wcm_pilot'
  | 'no_call_sid'
  | 'caregiver_primary'
  | 'patient_missing'
  | 'org_not_listed'
  | 'no_line_number'
  | 'lookup_failed';

const E164_RE = /^\+\d{10,15}$/;

/** The phone the patient is on: the dialed number on an outbound leg, the caller on an inbound one. */
export function lineNumberFor(line: { direction: string | null; to: string | null; from: string | null }): string | null {
  const direction = (line.direction ?? '').toLowerCase();
  const raw = direction.startsWith('outbound') ? line.to : direction === 'inbound' ? line.from : null;
  const phone = (raw ?? '').trim();
  return E164_RE.test(phone) ? phone : null;
}

function refusal(reason: string): InCallTextResult {
  return {
    ok: false,
    status: 'not_sent',
    reason,
    message: IN_CALL_TEXT_REFUSAL_GUIDANCE[reason] ?? IN_CALL_TEXT_REFUSAL_GUIDANCE.not_available,
  };
}

export interface InCallTextSessionOptions {
  sessionId: string;
  patientId: string;
  organizationId: string | null;
  /** The phone on the line (E.164). Never logged. */
  to: string;
  language: InCallTextLanguage;
  ports: InCallTextPorts;
  isIdentityVerified: () => boolean;
  /** This call's list of numbers Heather may give (read at send time; empty = none). */
  allowedNumbers: () => ReadonlyArray<{ phone: string }>;
}

export class InCallTextSession {
  private readonly sentBodies = new Set<string>();
  private readonly inFlight = new Map<string, Promise<InCallTextResult>>();
  private attempts = 0;

  constructor(private readonly opts: InCallTextSessionOptions) {}

  get language(): InCallTextLanguage {
    return this.opts.language;
  }

  get sentCount(): number {
    return this.sentBodies.size;
  }

  async handle(argumentsJson: string): Promise<InCallTextResult> {
    let result: InCallTextResult;
    try {
      result = await this.handleUnsafe(argumentsJson);
    } catch (error) {
      logger.warn('In-call text step failed', {
        callflowEvent: 'in_call_text.error',
        sessionId: this.opts.sessionId,
        patientId: this.opts.patientId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      result = refusal('send_failed');
    }
    logger.info('In-call text', {
      callflowEvent: result.ok ? 'in_call_text.sent' : 'in_call_text.not_sent',
      sessionId: this.opts.sessionId,
      patientId: this.opts.patientId,
      ...(result.ok ? { alreadySent: result.alreadySent === true } : { reason: result.reason }),
      sentCount: this.sentBodies.size,
    });
    return result;
  }

  private async handleUnsafe(argumentsJson: string): Promise<InCallTextResult> {
    if (!this.opts.isIdentityVerified()) return refusal('identity_not_verified');
    let message: unknown;
    try {
      message = (JSON.parse(argumentsJson || '{}') as { message?: unknown }).message;
    } catch {
      message = undefined;
    }
    const prepared = prepareInCallText(message, this.opts.allowedNumbers());
    if (!prepared.ok) return refusal(prepared.reason);
    const body = prepared.body;

    if (this.sentBodies.has(body)) {
      return { ok: true, status: 'sent', alreadySent: true, message: IN_CALL_TEXT_SENT_GUIDANCE };
    }
    // The same text asked for twice at once (a repeated tool call) goes out once.
    const pending = this.inFlight.get(body);
    if (pending) return pending;
    if (this.sentBodies.size + this.inFlight.size >= IN_CALL_TEXT_MAX_PER_CALL || this.attempts >= IN_CALL_TEXT_MAX_PER_CALL * 2) {
      return refusal('limit_reached');
    }

    const work = this.send(body).finally(() => this.inFlight.delete(body));
    this.inFlight.set(body, work);
    return work;
  }

  private async send(body: string): Promise<InCallTextResult> {
    const { ports, patientId } = this.opts;
    const patient = await ports.findPatient(patientId);
    if (!patient) return refusal('not_available');
    if (patient.optOutAt) return refusal('opted_out');
    if (!patientAllowsTexts(patient.caseContext)) return refusal('no_texts');
    const guard = await ports
      .contactAllowed({ patientId, organizationId: patient.organizationId, to: this.opts.to })
      .catch(() => ({ allowed: true }));
    if (!guard.allowed) return refusal('contact_refused');

    this.attempts += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), IN_CALL_TEXT_SEND_TIMEOUT_MS);
      timer.unref?.();
    });
    let sid: string | null = null;
    try {
      const outcome = await Promise.race([ports.sendSms({ to: this.opts.to, body }), timeout]);
      if (outcome === 'timeout') return refusal('send_uncertain');
      sid = outcome.sid;
    } catch {
      return refusal('send_failed');
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.sentBodies.add(body);
    // The patient's text thread shows it, and Heather's SMS replies see it as
    // context. Not awaited: the call should not wait on the row.
    void ports.saveMessage({ patientId, content: body, twilioSid: sid }).catch((error) => {
      logger.warn('In-call text was sent but not saved to the thread', {
        callflowEvent: 'in_call_text.thread_save_failed',
        sessionId: this.opts.sessionId,
        patientId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    });
    return { ok: true, status: 'sent', message: IN_CALL_TEXT_SENT_GUIDANCE };
  }
}

export interface StartInCallTextInput {
  sessionId: string;
  patientId: string | null | undefined;
  callSid: string | null | undefined;
  caregiverPrimary: boolean | undefined;
  isIdentityVerified: () => boolean;
  allowedNumbers: () => ReadonlyArray<{ phone: string }>;
}

export async function startInCallTextForCall(
  input: StartInCallTextInput,
  ports: InCallTextPorts
): Promise<{ session: InCallTextSession } | { session: null; reason: InCallTextInactiveReason }> {
  const inactive = (reason: InCallTextInactiveReason) => {
    logger.info('In-call texting not on for this call', {
      callflowEvent: 'in_call_text.inactive',
      sessionId: input.sessionId,
      patientId: input.patientId ?? null,
      reason,
    });
    return { session: null, reason } as const;
  };
  if (!isInCallTextEnabled()) return { session: null, reason: 'switch_off' };
  if (ports.isWcmPilotRuntime()) return inactive('wcm_pilot');
  if (!input.callSid) return inactive('no_call_sid');
  if (input.caregiverPrimary) return inactive('caregiver_primary');
  if (!input.patientId) return inactive('patient_missing');
  try {
    const patient = await ports.findPatient(input.patientId);
    if (!patient) return inactive('patient_missing');
    const slug = patient.organizationId ? await ports.orgSlug(patient.organizationId) : null;
    if (!slug || !inCallTextOrgSlugs().has(slug.trim().toLowerCase())) return inactive('org_not_listed');
    const to = lineNumberFor(await ports.callLine(input.callSid));
    if (!to) return inactive('no_line_number');
    const session = new InCallTextSession({
      sessionId: input.sessionId,
      patientId: patient.id,
      organizationId: patient.organizationId,
      to,
      language: patient.language === 'es' ? 'es' : 'en',
      ports,
      isIdentityVerified: input.isIdentityVerified,
      allowedNumbers: input.allowedNumbers,
    });
    logger.info('In-call texting on for this call', {
      callflowEvent: 'in_call_text.active',
      sessionId: input.sessionId,
      patientId: patient.id,
    });
    return { session };
  } catch (error) {
    logger.warn('In-call texting lookup failed; the call goes on without it', {
      callflowEvent: 'in_call_text.lookup_failed',
      sessionId: input.sessionId,
      patientId: input.patientId,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return { session: null, reason: 'lookup_failed' };
  }
}

/** The real ports (lazy imports, like the other voice-side features). */
export function createInCallTextPorts(): InCallTextPorts {
  return {
    async findPatient(patientId) {
      const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
      const row = await patientRepository.findById(patientId);
      if (!row) return null;
      return {
        id: row.id,
        organizationId: row.organizationId ?? null,
        optOutAt: row.optOutAt ?? null,
        caseContext: row.caseContext ?? null,
        language: row.language ?? null,
      };
    },
    async orgSlug(organizationId) {
      const { organizationRepository } = await import('../../../../../packages/storage/src/repositories/organization-repository');
      const org = await organizationRepository.getById(organizationId);
      return org?.slug ?? null;
    },
    async callLine(callSid) {
      const { createVoiceClient } = await import('../../../../../packages/transport/src/voice-client');
      return createVoiceClient().getCallLine(callSid);
    },
    async contactAllowed(input) {
      // A text the patient asked for on a live call is a reply, like a reply to
      // a patient who texts in: the safety-path form of assertAutomatedContactAllowed.
      const { assertAutomatedContactAllowedForSafetyPath } = await import(
        '../../../../../packages/storage/src/lib/outbound-dial-target'
      );
      const decision = await assertAutomatedContactAllowedForSafetyPath(input);
      return decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason };
    },
    async sendSms({ to, body }) {
      const { createSMSClient } = await import('../../../../../packages/transport/src/sms-client');
      const result = await createSMSClient().sendSMS({ to, body });
      return { sid: result.sid ?? null };
    },
    async saveMessage({ patientId, content, twilioSid }) {
      const { messageRepository } = await import('../../../../../packages/storage/src/repositories/message-repository');
      const row = await messageRepository.create({
        patientId,
        direction: 'outbound',
        content,
        channel: 'sms',
        twilioSid,
        createdAt: new Date(),
      });
      return row ? { id: row.id } : null;
    },
    isWcmPilotRuntime() {
      return isWcmPilotRuntime();
    },
  };
}
