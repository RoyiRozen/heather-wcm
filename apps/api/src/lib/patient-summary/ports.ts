/**
 * Patient summary: every side effect the worker and the sender need, behind
 * one object so tests pass fakes. Repositories and heavy modules are imported
 * lazily, inside the functions, so a flag-off server never loads them.
 */
import type { Patient } from '../../../../../packages/storage/src/schema';
import type { SummaryChat } from '../../../../../packages/triage/src/patient-summary/draft';
import { parseSummaryMode, summaryModeSettingKey } from '../../../../../packages/triage/src/patient-summary/settings';
import type { PatientSummaryStore, PatientSummaryRow } from '../../../../../packages/triage/src/patient-summary/store';
import type { SummaryMode } from '../../../../../packages/triage/src/patient-summary/types';
import type { RawSummaryData } from './inputs';

export const SUMMARY_MODEL_TIMEOUT_MS = 20_000;

export interface PatientSummaryPorts {
  store: PatientSummaryStore;
  now(): Date;
  findPatient(patientId: string): Promise<Patient | null>;
  orgSlug(organizationId: string): Promise<string | null>;
  /** Everything one draft is built from; null when the transcript or patient is gone. */
  loadRaw(row: PatientSummaryRow): Promise<RawSummaryData | null>;
  chat: SummaryChat;
  summaryMode(organizationId: string | null): Promise<SummaryMode>;
  isOutreachOnHold(): Promise<boolean>;
  contactAllowed(input: { patientId: string; organizationId: string | null; to: string }): Promise<{ allowed: boolean; reason?: string }>;
  sendSms(input: { to: string; body: string }): Promise<{ sid: string | null; status: string | null }>;
  saveMessage(input: { patientId: string; content: string; twilioSid: string | null }): Promise<{ id: string } | null>;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('summary_model_timeout')), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** The Twilio delivery callback for summary texts (the existing sms-status route). */
export function summaryStatusCallbackUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = (env.BASE_URL ?? '').trim().replace(/\/+$/, '');
  return /^https:\/\//.test(base) ? `${base}/webhooks/twilio/sms-status` : undefined;
}

export function realPatientSummaryPorts(): PatientSummaryPorts {
  return {
    get store() {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { patientSummaryRepository } = require('../../../../../packages/storage/src/repositories/patient-summary-repository') as typeof import('../../../../../packages/storage/src/repositories/patient-summary-repository');
      return patientSummaryRepository as unknown as PatientSummaryStore;
    },
    now: () => new Date(),

    async findPatient(patientId) {
      const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
      return (await patientRepository.findById(patientId)) ?? null;
    },

    async orgSlug(organizationId) {
      const { organizationRepository } = await import('../../../../../packages/storage/src/repositories/organization-repository');
      const org = await organizationRepository.getById(organizationId);
      return org?.slug ?? null;
    },

    async loadRaw(row) {
      const [
        { transcriptRepository },
        { patientRepository },
        { streamingSessionRepository },
        { medicationRepository },
        { escalationRepository },
        { symptomCheckRepository },
        { systemSettingsRepository },
        { isConsumerPatient },
        { readPaperFacts },
        { isEdPatientRecord },
        { deriveCallContextFromTranscript },
      ] = await Promise.all([
        import('../../../../../packages/storage/src/repositories/transcript-repository'),
        import('../../../../../packages/storage/src/repositories/patient-repository'),
        import('../../../../../packages/storage/src/repositories/streaming-session-repository'),
        import('../../../../../packages/storage/src/repositories/medication-repository'),
        import('../../../../../packages/storage/src/repositories/escalation-repository'),
        import('../../../../../packages/storage/src/repositories/symptom-check-repository'),
        import('../../../../../packages/storage/src/repositories/system-settings-repository'),
        import('../../../../../packages/storage/src/lib/consumer-patient'),
        import('../paper-facts/read'),
        import('../ed-discharge-context'),
        import('../ed-transitions-post-call'),
      ]);
      const [transcript, patient] = await Promise.all([
        transcriptRepository.findById(row.transcriptId),
        patientRepository.findById(row.patientId),
      ]);
      if (!transcript || !patient) return null;
      const session = row.conversationKey ? await streamingSessionRepository.findById(row.conversationKey).catch(() => undefined) : undefined;
      const startedAt = new Date(transcript.startedAt);
      const endedAt = session?.endedAt ?? row.conversationEndedAt ?? new Date(transcript.updatedAt);

      const [medications, byTranscript, recent, checks, callContext, edPhone, edHours] = await Promise.all([
        medicationRepository.findByPatientId(patient.id, true).catch(() => []),
        escalationRepository.findByTranscriptId(row.transcriptId).catch(() => []),
        escalationRepository.findRecentForPatient({ patientId: patient.id, since: new Date(startedAt.getTime() - 60_000) }).catch(() => []),
        symptomCheckRepository.listSymptomChecksForPatient(patient.id, 20).catch(() => []),
        deriveCallContextFromTranscript(row.transcriptId).catch(() => ({ callVariant: null, purpose: null })),
        systemSettingsRepository.getEdFollowUpOfficePhone().catch(() => null),
        systemSettingsRepository.getEdFollowUpOfficeHours().catch(() => null),
      ]);
      const windowEnd = endedAt.getTime() + 2 * 60_000;
      const escalations = new Map<string, { id: string; level: string; promptType: string; reason: string }>();
      for (const e of [...byTranscript, ...recent]) {
        const at = new Date(e.createdAt).getTime();
        if (e.transcriptId !== row.transcriptId && at > windowEnd) continue;
        escalations.set(e.id, { id: e.id, level: e.level, promptType: e.promptType, reason: e.reason });
      }
      const symptomChecks = checks
        .filter((c) => (row.conversationKey && c.conversationKey === row.conversationKey) || c.transcriptId === row.transcriptId)
        .map((c) => ({ id: c.id, family: c.family, decision: c.decision ?? null }));

      return {
        patient: {
          id: patient.id,
          firstName: patient.firstName ?? null,
          language: patient.language ?? null,
          caseContext: patient.caseContext,
          coordinatorPhone: patient.coordinatorPhone ?? null,
          phone: patient.phone ?? null,
          optOutAt: patient.optOutAt ?? null,
        },
        isEd: isEdPatientRecord(patient),
        isConsumer: isConsumerPatient(patient),
        transcript: { id: transcript.id, messages: transcript.messages, startedAt, updatedAt: new Date(transcript.updatedAt) },
        session: session ? { contactedRole: session.contactedRole ?? null, endedAt: session.endedAt ?? null } : null,
        callVariant: callContext.callVariant,
        paperFacts: readPaperFacts(patient.caseContext, process.env, { patientId: patient.id }),
        medications: medications.map((m) => ({
          medicationName: m.medicationName,
          dosage: m.dosage ?? null,
          frequency: m.frequency ?? null,
          dischargeDirective: m.dischargeDirective ?? null,
          isActive: m.isActive ?? null,
        })),
        escalations: [...escalations.values()],
        symptomChecks,
        edOffice: edPhone ? { phone: edPhone, hoursSet: !!edHours && edHours.weekly.length > 0 } : null,
      };
    },

    async chat(messages) {
      const [{ OpenAIClient }, { resolveLlmModel }] = await Promise.all([
        import('../../../../../packages/models/src/openai-client'),
        import('../../../../../packages/models/src/model-roles'),
      ]);
      if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for patient summaries');
      const resolved = resolveLlmModel('patient_conversation_summary');
      const client = new OpenAIClient(process.env.OPENAI_API_KEY, resolved.model);
      const result = await withTimeout(
        client.chat({
          feature: 'patient_conversation_summary',
          reasoningEffort: resolved.reasoningEffort,
          messages,
          temperature: 0.2,
          maxTokens: 700,
          response_format: { type: 'json_object' },
        }),
        SUMMARY_MODEL_TIMEOUT_MS
      );
      return { content: result.message.content ?? null, model: result.model ?? client.model };
    },

    async summaryMode(organizationId) {
      if (!organizationId) return 'review';
      const { systemSettingsRepository } = await import('../../../../../packages/storage/src/repositories/system-settings-repository');
      return parseSummaryMode(await systemSettingsRepository.get(summaryModeSettingKey(organizationId)).catch(() => null));
    },

    async isOutreachOnHold() {
      const { isOutreachOnHold } = await import('../../../../../packages/storage/src/lib/outreach-hold');
      return isOutreachOnHold();
    },

    async contactAllowed(input) {
      const { assertAutomatedContactAllowed } = await import('../../../../../packages/storage/src/lib/outbound-dial-target');
      const decision = await assertAutomatedContactAllowed(input);
      return decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason };
    },

    async sendSms({ to, body }) {
      const { createSMSClient } = await import('../../../../../packages/transport/src/sms-client');
      // One attempt, never the retrying sender: a send that went through but
      // timed out would otherwise go out twice. A failure is send_failed.
      const result = await createSMSClient().sendSMS({ to, body, statusCallback: summaryStatusCallbackUrl() });
      return { sid: result.sid ?? null, status: result.status ?? null };
    },

    async saveMessage({ patientId, content, twilioSid }) {
      const { messageRepository } = await import('../../../../../packages/storage/src/repositories/message-repository');
      const row = await messageRepository.create({ patientId, direction: 'outbound', content, channel: 'sms', twilioSid, createdAt: new Date() });
      return row ? { id: row.id } : null;
    },
  };
}
