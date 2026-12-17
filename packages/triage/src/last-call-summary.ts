import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { devPatientTestingRepository } from '../../storage/src/repositories/dev-patient-testing-repository';
import { patientCallSummaryRepository } from '../../storage/src/repositories/patient-call-summary-repository';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import type { Transcript } from '../../storage/src/db';
import {
  CALL_SUMMARY_TOPICS,
  parseStructuredCallSummary,
  type StructuredCallSummary,
} from '../../storage/src/types/call-summary';
import { capText, isLastCallSummaryEnabled, LAST_CALL_SUMMARY_MODEL } from './call-summary-config';
import { closeDueDaySummaries, dateFromDayKey, dayKeyOf } from './day-call-summary';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('last-call-summary');

/** Hard cap so the note stays a bounded headline, never a growing blob. */
export const MAX_SUMMARY_CHARS = 500;

/** Below this many spoken turns a call is too thin to summarize usefully. */
const MIN_SPOKEN_MESSAGES = 4;

// Re-exported so the many existing importers keep working; they moved out to
// break the cycle with the day rollup this module now triggers.
export { LAST_CALL_SUMMARY_MODEL, isLastCallSummaryEnabled, capText };

type TranscriptMessage = { role?: unknown; content?: unknown };

/** Render a transcript to plain "Patient:/Heather:" lines, dropping the system prompt. */
export function renderTranscriptForSummary(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  return (messages as TranscriptMessage[])
    .filter((m) => m && m.role && m.role !== 'system')
    .map((m) => {
      let c: unknown = m.content;
      if (Array.isArray(c)) {
        c = c
          .map((x) => (x && typeof x === 'object' ? ((x as any).text ?? (x as any).transcript ?? '') : ''))
          .join(' ');
      }
      const text = typeof c === 'string' ? c : JSON.stringify(c);
      const who = m.role === 'assistant' ? 'Heather' : 'Patient';
      return `${who}: ${text.replace(/\s+/g, ' ').trim()}`;
    })
    .filter((line) => line.length > 8)
    .join('\n');
}

/** A transcript is summary-eligible only if it is a real patient call with substance. */
export function isEligibleTranscript(transcript: Pick<Transcript, 'createdByUserId' | 'messages'>): boolean {
  // Dashboard/playground/web transcripts carry createdByUserId and are not patient memory sources.
  if (transcript.createdByUserId) return false;
  const spoken = Array.isArray(transcript.messages)
    ? (transcript.messages as TranscriptMessage[]).filter((m) => m && m.role && m.role !== 'system').length
    : 0;
  return spoken >= MIN_SPOKEN_MESSAGES;
}

export function capSummary(text: string): string {
  return capText(text, MAX_SUMMARY_CHARS);
}

export function buildSummaryPrompt(transcript: string): string {
  return `You are writing a brief CONTINUITY NOTE for Heather, an AI heart-failure care companion, to read at the START of her NEXT phone call with this patient. Its only job is to remind Heather what happened last call so she does not re-ask basics or deny that they spoke.

Return ONLY a JSON object with exactly these two keys:

{
  "note": "<2-3 sentences, at most ~380 characters, plain prose>",
  "items": [ { "topic": "<topic>", "detail": "<one short sentence>", "openLoop": <true|false> } ],
  "educationGiven": [ "<short label of something Heather EXPLAINED or TAUGHT>" ]
}

"note" rules:
- Use ONLY facts explicitly stated in the transcript. Do not infer or invent clinical values.
- This is CONTEXT, not chart truth. Do not imply any escalation, diagnosis, or instruction.
- Include, when present: how the patient was doing / main symptoms, any weight reported, and medication status.
- MISSING DATA (important): if the patient asked for information Heather could NOT provide because it was not available in her records or knowledge base (for example specific sodium or fluid targets, an appointment date, a medication list), explicitly flag it as not on file / missing and still needed from the care team. State it as a data gap to be filled, distinct from the patient simply being unsure.
- Begin the note with the patient's first name if it appears in the transcript.
- Neutral, factual tone.

"items" rules — this is what lets Heather bring each thing up at the RIGHT moment of the next call instead of reciting everything at the start:
- One entry per thing worth carrying forward. Usually 2-5 entries. Use [] if the call carried nothing forward.
- "topic" MUST be one of: ${CALL_SUMMARY_TOPICS.join(', ')}.
- Choose the topic by which part of the check-in the item belongs to. A missed dose or a refill problem is "medications". A scale or a reported weight is "weight". Salt or fluid limits are "fluids_sodium". A visit or a callback is "appointments". Breathing, swelling, fatigue, pain are "symptoms".
- Use "misc" ONLY for things that fit none of the above — mood, family or caregiver issues, transport, money worries, or a question Heather could not answer. These get raised at the END of the next call, so do not put clinical topics here to make them come up sooner.
- "openLoop" is true when it was left unresolved and needs following up on the next call (a barrier, something the patient was going to sort out, an unanswered question). False for context that needs no action.
- "detail" is one short sentence Heather can act on, in plain language. No dosing, no instruction.

"educationGiven" rules — this is what Heather TAUGHT, not what the patient said:
- List each thing Heather EXPLAINED, taught, or gave a reason for. Short topic labels only, not the explanation itself: "why daily weights matter", "why to weigh at the same time each morning", "what a water pill does", "reading a food label for sodium", "which symptoms mean call 911".
- Include it only if Heather actually delivered the teaching on THIS call. Naming a topic, or asking a question about it, is not teaching it.
- Use [] if Heather gathered information but explained nothing — that is a common and important outcome, so do not invent entries to fill it.
- Do NOT include instructions to contact the care team, escalation statements, or anything the patient taught Heather.

TRANSCRIPT:
${transcript}`;
}

/**
 * Pull the note + items back out of the model's JSON.
 *
 * Falls back to treating the whole response as prose when it is not valid JSON,
 * so a model that ignores the format still produces a usable continuity note —
 * Heather loses the per-topic ordering for that call, not her memory of it.
 */
export function parseSummaryResponse(raw: string): {
  note: string;
  structured: StructuredCallSummary | null;
} {
  const text = (raw ?? '').trim();
  if (!text) return { note: '', structured: null };

  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    return { note: capSummary(text), structured: null };
  }

  try {
    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as {
      note?: unknown;
      items?: unknown;
      educationGiven?: unknown;
    };
    const note = typeof parsed.note === 'string' ? capSummary(parsed.note) : '';
    const structured = parseStructuredCallSummary({
      items: parsed.items,
      educationGiven: parsed.educationGiven,
    });
    return { note: note || capSummary(text), structured };
  } catch {
    return { note: capSummary(text), structured: null };
  }
}

/**
 * Generate + persist the patient's last-call continuity note. Runs post-call as a
 * fire-and-forget step (independent of the heavier Memory V2 extraction) so it is
 * ready before the next call without gating the call teardown.
 */
export async function writeLastCallSummary(input: { transcriptId: string }): Promise<void> {
  if (!isLastCallSummaryEnabled()) return;
  if (!process.env.OPENAI_API_KEY) return;

  try {
    const transcript = await transcriptRepository.findById(input.transcriptId);
    if (!transcript || !transcript.patientId) return;
    if (!isEligibleTranscript(transcript)) {
      logger.info('Skipping last-call summary: transcript not eligible', {
        transcriptId: input.transcriptId,
      });
      return;
    }

    const rendered = renderTranscriptForSummary(transcript.messages);
    if (!rendered) return;

    const client = new OpenAIClient(process.env.OPENAI_API_KEY, LAST_CALL_SUMMARY_MODEL);
    const response = await client.chat({
      feature: 'last_call_summary',
      usageContext: { transcriptId: input.transcriptId, patientId: transcript.patientId },
      messages: [{ role: 'user', content: buildSummaryPrompt(rendered) }],
      temperature: 0,
      maxTokens: 300,
      response_format: { type: 'json_object' },
      reasoningEffort: resolveLlmModel('last_call_summary').reasoningEffort,
    });

    const { note: summary, structured } = parseSummaryResponse(response.message.content ?? '');
    if (!summary) {
      logger.warn('Last-call summary model returned empty content', {
        transcriptId: input.transcriptId,
      });
      return;
    }

    // Which day this call belongs to, from the patient's EFFECTIVE clock. The
    // test lab runs a whole protocol inside one wall-clock hour under a simulated
    // clock, so deriving the day from now() would file Day 0 and Day 7 under the
    // same date. Real patients have no override, so this is wall-clock time.
    const effectiveDay = dayKeyOf(
      await devPatientTestingRepository
        .nowForPatient(transcript.patientId, { useDevOverride: true })
        .catch(() => new Date())
    );

    await patientCallSummaryRepository.upsert({
      patientId: transcript.patientId,
      summary,
      structured,
      sourceTranscriptId: transcript.id,
      effectiveDay,
      model: response.model ?? client.model,
    });

    // This call may be the one that proves an earlier day is over, or the one
    // that fills the day's last slot. Best-effort: the day rollup is context for
    // a later call, never a reason to fail the note that was just written.
    await closeDueDaySummaries({
      patientId: transcript.patientId,
      now: dateFromDayKey(effectiveDay) ?? new Date(),
    }).catch((error) => {
      logger.error('Failed to close day summaries', error, {
        patientId: transcript.patientId,
      });
    });

    logger.info('Wrote last-call summary', {
      patientId: transcript.patientId,
      transcriptId: input.transcriptId,
      chars: summary.length,
      model: response.model ?? client.model,
      structuredItemCount: structured?.items.length ?? 0,
      // Visible so a model that quietly stops returning JSON shows up as a run of
      // notes with no items, rather than silently losing the per-topic ordering.
      structuredParsed: structured !== null,
    });
  } catch (error) {
    logger.error('Failed to write last-call summary', error, { transcriptId: input.transcriptId });
  }
}
