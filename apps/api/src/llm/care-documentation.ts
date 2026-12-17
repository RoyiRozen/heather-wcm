/**
 * Care Management Documentation Generator
 * Generates structured care management follow-up notes from conversations
 */

import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createLogger } from '../../../../packages/common/src/logger';
import {
  createOpenAIClient,
  type ChatOptions,
} from '../../../../packages/models/src/openai-client';
import type { LlmUsageContext } from '../../../../packages/models/src/llm-usage';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';
import type { Patient } from '../../../../packages/storage/src/schema';
import type { Transcript } from '../../../../packages/storage/src/schema';
import { clinicalConcernRepository } from '../../../../packages/storage/src/repositories/clinical-concern-repository';

const logger = createLogger('care-documentation');

export const SUCCESSFUL_CARE_NOTE_WORD_LIMIT = 120;

// max_completion_tokens includes reasoning tokens for GPT-5 models. A 400-token
// ceiling could be exhausted before the model emitted the short visible note.
// Keep the user-visible length in the prompt contract instead of using the
// completion budget as a proxy for note length.
export const CARE_NOTE_MAX_COMPLETION_TOKENS = 1600;

export interface CareNoteParams {
  patient: Patient;
  transcript: Transcript;
  channel: 'sms' | 'voice';
  outcome: 'completed' | 'no-contact';
  startedAt: Date;
  endedAt?: Date;
  careManagerName?: string;
  callDuration?: number; // in seconds
  /** What happened on an unreached attempt, when the caller knows (no-contact template). */
  noContactReason?: NoContactReason;
}

/**
 * Why an attempt reached nobody. `no_response` = the call connected and
 * Heather spoke, but the patient never did (voicemail, answering machine,
 * silence). Anything the caller does not know stays generic.
 */
export type NoContactReason = 'no-answer' | 'busy' | 'failed' | 'no_response';

// Care-manager call summary. Replaces the former ~400-word EHR-style outreach
// note (Contact Type / MRN / Risk Stratification / Time Spent / e-signature)
// that care managers reported as an unreadable wall of text. See
// HEATHER_SUMMARY_SPEC (Royi, 6/6; Rishabh sign-off). Five fixed sections,
// red flags first, ~120-word budget, transcript + discharge-instruction facts
// only. The dashboard renderer (CareNoteSummary.tsx `parseCareNote`) keys off
// these exact headers — keep the two in sync.
export const SUCCESSFUL_OUTREACH_TEMPLATE = `You write a post-call summary for care managers reviewing many patients quickly.

You will receive: patient info (including their primary diagnosis, discharge
medications, follow-up appointment, and warning symptoms), a transcript of the
call between the AI care companion and the patient, and call metadata.

OUTPUT FORMAT — exactly these five sections, in this order, these exact headers:

⚑ RED FLAGS & ESCALATIONS
STATUS
MEDS
FOLLOW-UPS
PLAN

RULES:
1. Aim for 90-${SUCCESSFUL_CARE_NOTE_WORD_LIMIT} words total across all bullets; never exceed ${SUCCESSFUL_CARE_NOTE_WORD_LIMIT} words. Every bullet is ONE line. No paragraphs. No sub-bullets.
2. ⚑ RED FLAGS & ESCALATIONS is always first and always present. List each warning-list symptom the patient
   reported, or each time the patient asked for a provider, with "Provider notified." If
   neither occurred, write exactly: "None — no warning-list symptoms reported; no provider
   requested."
3. Use ONLY information from the call transcript and the patient's discharge instructions
   (diagnosis, medications, follow-up appointment, warning symptoms provided in the patient info).
   Never invent, infer, or pad. If a topic was not discussed, say "Not discussed" or note in
   PLAN that the call ended before it was covered.
4. Scope is limited to: follow-up appointments, medications, symptoms to watch for. Do not
   add risk stratification, time spent, signatures, insurance, demographics, education
   boilerplate, or "patient verbalized understanding" filler.
5. STATUS = symptoms reviewed against the discharge warning list. MEDS = adherence and
   questions against the discharge med list. FOLLOW-UPS = appointments from discharge
   instructions and their booking status. PLAN = concrete next steps only.
   If patient info includes symptomsReportedNotEscalated entries, list each one as its own
   STATUS bullet prefixed "Reported (not escalated):" — these were recorded during the call
   and the patient was told the care team would see them here.
6. Plain language a nurse can scan in 5 seconds. No abbreviations a new care manager
   wouldn't know.
7. Output the five section headers and their bullets only — no title line, no preamble, no closing.`;

const ATTEMPTED_OUTREACH_TEMPLATE = `You are a care management documentation assistant for heart failure patients.

Generate a brief "Attempted outreach / unable to reach" note in this exact format:

---

Care Management Follow-Up Outreach

Contact Type: [Telephone – Attempted outreach, no contact OR SMS – No response received]
Date/Time: [Date, Time]
Care Manager: [Name], RN, CCM

Reason for Outreach:
Post-discharge HF follow-up call to assess status, review medications, and reinforce discharge plan.

Summary:
- [For phone: Call placed to patient's primary number on file. No answer; voicemail reached.]
- [For phone: HIPAA-compliant voicemail left: Identified self by name and role. Stated calling from Weill Cornell Medicine about recent hospital stay. Requested call-back to Care Management line. Did not include diagnosis or sensitive clinical details.]
- [For SMS: Message sent to patient's primary number. No response received within expected timeframe.]

Plan:
- Second outreach attempt planned within 48 hours if no call-back.
- If still no contact after 3 attempts on different days/times, will notify PCP and close episode per department protocol.

Time Spent:
[Duration] minutes (includes chart review, call attempt, voicemail/message, documentation).

Signed,
[Care Manager Name], RN, CCM

---

Use ONLY information provided. Keep it brief and factual.`;

function hasPatientMessage(messages: unknown): boolean {
  return (
    Array.isArray(messages) &&
    messages.some(
      (message) =>
        message && typeof message === 'object' && (message as { role?: unknown }).role === 'user'
    )
  );
}

function formatNoteDateTime(startedAt: Date): { date: string; time: string } {
  return {
    date: startedAt.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' }),
    time: startedAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
  };
}

function noContactSummaryLine(channel: 'sms' | 'voice', reason: NoContactReason | undefined): string {
  if (channel === 'sms') return "Message sent to the patient's number on file. No reply received.";
  switch (reason) {
    case 'no-answer':
      return "Call placed to the patient's number on file. No answer.";
    case 'busy':
      return "Call placed to the patient's number on file. Line busy.";
    case 'failed':
      return "Call placed to the patient's number on file. The call did not connect.";
    case 'no_response':
      return 'Call connected and Heather spoke. The patient did not respond (voicemail, answering machine, or silence).';
    default:
      return "Call placed to the patient's number on file. The patient was not reached.";
  }
}

/**
 * "Attempted outreach" note for an attempt that reached nobody (LLM cost plan
 * 1.2, W2). An empty transcript gives a model nothing to write from, so this
 * is a fixed template with the same headings as the notes the model used to
 * write (the dashboard's parseCareNote reads them the same way). It states
 * only what the code knows: no voicemail claim, no clinician credential, no
 * staff time, no HF-specific wording.
 */
export function buildNoContactCareNote(params: {
  channel: 'sms' | 'voice';
  startedAt: Date;
  endedAt?: Date;
  careManagerName?: string;
  callDuration?: number;
  reason?: NoContactReason;
}): string {
  const careManager = params.careManagerName || 'AI Care Companion';
  const { date, time } = formatNoteDateTime(params.startedAt);
  const minutes = params.callDuration
    ? Math.ceil(params.callDuration / 60)
    : params.endedAt
      ? Math.max(1, Math.ceil((params.endedAt.getTime() - params.startedAt.getTime()) / 60_000))
      : null;
  const contactType =
    params.channel === 'sms'
      ? 'SMS – No response received'
      : 'Telephone – Attempted outreach, no contact';
  const attempt = params.channel === 'sms' ? 'Automated message' : 'Automated call attempt';

  return [
    'Care Management Follow-Up Outreach',
    '',
    `Contact Type: ${contactType}`,
    `Date/Time: ${date}, ${time}`,
    `Care Manager: ${careManager}`,
    '',
    'Reason for Outreach:',
    'Post-discharge follow-up to check on symptoms, review medications, and reinforce the discharge plan.',
    '',
    'Summary:',
    `- ${noContactSummaryLine(params.channel, params.reason)}`,
    '',
    'Plan:',
    "- Further attempts follow the patient's outreach schedule.",
    '',
    'Time Spent:',
    `${attempt}${minutes ? `, ${minutes} min` : ''}. No care manager time.`,
    '',
    'Signed,',
    careManager,
  ].join('\n');
}

export function buildCareNoteChatOptions(
  messages: ChatCompletionMessageParam[],
  usageContext?: LlmUsageContext
): ChatOptions {
  return {
    feature: 'care_note',
    ...(usageContext ? { usageContext } : {}),
    messages,
    temperature: 0.3,
    maxTokens: CARE_NOTE_MAX_COMPLETION_TOKENS,
    reasoningEffort: resolveLlmModel('care_note').reasoningEffort,
  };
}

/**
 * The exact messages generateCareManagementNote sends for a note written by
 * the model. Exported so the side-by-side model check (scripts/llm-compare.ts,
 * LLM cost plan 2.2) replays production inputs byte for byte.
 */
export async function buildCareNoteMessages(params: CareNoteParams): Promise<ChatCompletionMessageParam[]> {
  const {
    patient,
    transcript,
    channel,
    outcome,
    startedAt,
    endedAt,
    careManagerName = 'AI Care Companion',
    callDuration,
  } = params;

  // Parse patient case context if available
  let patientContext: any = {};
  if (patient.caseContext) {
    try {
      patientContext = JSON.parse(patient.caseContext);
    } catch (e) {
      logger.warn('Failed to parse patient case context', { patientId: patient.id });
    }
  }

  // Derive the primary diagnosis from the patient record rather than hardcoding
  // HF — this generator runs for the general ED pilot too (UTIs, lacerations…).
  // Prefer the structured column, then the discharge diagnosis captured in
  // caseContext, then a legacy `diagnosis` field; never assume HFrEF.
  const primaryDx =
    patient.primaryDiagnosis ??
    patientContext.dischargeDiagnosis ??
    patientContext.diagnosis ??
    'Not documented';

  // Build patient info for the prompt. The summary scope is follow-up
  // appointments, medications, and warning symptoms, so we surface the
  // discharge-instruction facts (from caseContext) the prompt grades against.
  // 2.3 (2026-08-20): symptoms recorded on THIS call that did not meet
  // escalation criteria (log_symptom_report → clinical_concern_observations)
  // get their own heading in the note, so "recorded" is verifiably true.
  let symptomsReportedNotEscalated: Array<{ symptom: string; detail: string }> = [];
  if (transcript.id) {
    try {
      const observations = await clinicalConcernRepository.findObservationsByTranscriptId(
        transcript.id
      );
      symptomsReportedNotEscalated = observations
        .filter((observation) => observation.source === 'realtime_symptom_report')
        .map((observation) => ({
          symptom: observation.summary?.split(':')[0]?.trim() || 'symptom',
          detail: observation.summary ?? '',
        }));
    } catch (error) {
      logger.warn('Failed to load symptom observations for care note (continuing without)', {
        patientId: patient.id,
        transcriptId: transcript.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const patientInfo = {
    name: `${patient.firstName ?? ''} ${patient.lastName ?? ''}`.trim() || 'Unknown',
    mrn: patient.mrn ?? null,
    primaryDiagnosis: primaryDx,
    dischargeDate: patient.dischargeDate ? new Date(patient.dischargeDate).toLocaleDateString() : null,
    language: patient.language === 'es' ? 'Spanish' : 'English',
    dischargeMedications: patientContext.medications ?? [],
    warningSymptoms: patientContext.warningSymptoms ?? [],
    followUpAppointment: patientContext.followUpAppointment ?? null,
    backgroundInfo: patientContext.backgroundInfo ?? null,
    symptomsReportedNotEscalated,
  };

  // Calculate duration
  const durationMinutes = callDuration
    ? Math.ceil(callDuration / 60)
    : endedAt && startedAt
      ? Math.ceil((endedAt.getTime() - startedAt.getTime()) / (1000 * 60))
      : null;

  // Format timestamps
  const dateStr = startedAt.toLocaleDateString('en-US', {
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
  });
  const startTimeStr = startedAt.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
  });
  const endTimeStr = endedAt
    ? endedAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
    : startTimeStr;

  // Select template based on outcome
  const systemPrompt = outcome === 'completed' ? SUCCESSFUL_OUTREACH_TEMPLATE : ATTEMPTED_OUTREACH_TEMPLATE;

  // Format transcript messages for the prompt
  const transcriptMessages = Array.isArray(transcript.messages)
    ? transcript.messages
        .filter((m: any) => m.role !== 'system')
        .map((m: any) => `${m.role === 'user' ? 'PATIENT' : 'AI'}: ${m.content}`)
        .join('\n\n')
    : 'No transcript available';

  // Build the user message with all context
  const userMessage = JSON.stringify(
    {
      patient: patientInfo,
      channel: channel === 'sms' ? 'SMS' : 'Telephone',
      outcome,
      dateTime: {
        date: dateStr,
        startTime: startTimeStr,
        endTime: endTimeStr,
        durationMinutes,
      },
      careManagerName,
      transcript: transcriptMessages,
    },
    null,
    2
  );

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];
}

/**
 * Generate a care management note from a conversation transcript
 */
export async function generateCareManagementNote(params: CareNoteParams): Promise<string> {
  const {
    patient,
    transcript,
    channel,
    outcome,
    startedAt,
    endedAt,
    careManagerName = 'AI Care Companion',
    callDuration,
    noContactReason,
  } = params;

  // Nobody answered and nothing was said back: nothing for a model to read.
  if (outcome === 'no-contact' && !hasPatientMessage(transcript.messages)) {
    logger.info('No-contact care note written from template (no model call)', {
      patientId: patient.id,
      channel,
      reason: noContactReason ?? null,
    });
    return buildNoContactCareNote({
      channel,
      startedAt,
      endedAt,
      careManagerName,
      callDuration,
      reason: noContactReason,
    });
  }

  logger.info('Generating care management note', {
    patientId: patient.id,
    channel,
    outcome,
    messageCount: Array.isArray(transcript.messages) ? transcript.messages.length : 0,
  });

  const messages = await buildCareNoteMessages(params);

  try {
    const client = createOpenAIClient('care_note');
    const result = await client.chat(
      buildCareNoteChatOptions(messages, {
        patientId: patient.id,
        transcriptId: transcript.id || null,
      })
    );

    const note = typeof result.message.content === 'string'
      ? result.message.content
      : 'Failed to generate note';

    logger.info('Care management note generated', {
      patientId: patient.id,
      noteLength: note.length,
    });

    return note;
  } catch (error) {
    logger.error('Failed to generate care management note', error);
    throw error;
  }
}
