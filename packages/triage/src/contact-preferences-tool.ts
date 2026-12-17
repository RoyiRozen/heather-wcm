/**
 * record_contact_preferences — the Call 0 write-back tool (Block 12, 2026-08-18).
 *
 * Writes what the patient said on the setup call into their contact
 * preferences (caseContext.contactTiming, the same store the enrollment form
 * and the contact-time reasoner already use — one store, not a second one),
 * appends a contact-outcome 'preference' event, and applies the preferences to
 * the already-scheduled protocol (time of day + frequency).
 */
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { createLogger } from '../../common/src/logger';
import {
  readContactTimingPrefs,
  writeContactTimingPrefs,
  PREFERRED_TIME_OF_DAY_TO_HHMM,
  type ContactTimingPrefs,
  type PreferredTimeOfDay,
  type ContactFrequency,
  type PreferredChannel,
} from '../../scheduler/src/scheduling-preferences';

const logger = createLogger('contact-preferences-tool');

export const RECORD_CONTACT_PREFERENCES_TOOL_NAME = 'record_contact_preferences';

const CHANNELS: PreferredChannel[] = ['voice', 'sms', 'either'];
const FREQUENCIES: ContactFrequency[] = ['daily', 'every_other_day', 'twice_weekly', 'weekly'];
const TIMES: PreferredTimeOfDay[] = ['morning', 'midday', 'afternoon', 'evening'];

export function getContactPreferencesTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: RECORD_CONTACT_PREFERENCES_TOOL_NAME,
      description:
        'Call 0 / setup call: record what the patient told you about how to reach them. Call it as soon as they answer each question (or once with everything at the end). Only include fields the patient actually answered — never guess.',
      parameters: {
        type: 'object',
        properties: {
          numberConfirmed: { type: 'boolean', description: 'true when the patient confirmed this number is the best one to reach them on.' },
          savedContact: { type: 'boolean', description: 'true when the patient agreed to save Heather’s number.' },
          preferredChannel: { type: 'string', enum: CHANNELS, description: 'How they want to be reached: voice (calls), sms (texts), or either.' },
          contactFrequency: { type: 'string', enum: FREQUENCIES, description: 'How often contact is okay.' },
          preferredTimeOfDay: { type: 'string', enum: TIMES, description: 'Best time of day. Use preferredCallTime instead if they named a specific time.' },
          preferredCallTime: { type: 'string', description: 'A specific local time they named, 24-hour "HH:MM" (e.g. "10:30"). Optional.' },
          note: { type: 'string', description: 'Short free-text detail (e.g. "not before 10, works nights"). Optional.' },
        },
      },
    },
  };
}

/**
 * ED pilot program (F12, PLAN 6.6.3, behind ED_SAFETY_OPS): the same tool with a
 * "no texts" choice, for ED calls and ED texts only. The HF schema above is
 * untouched (a tool schema is prompt text; HF stays byte-identical).
 *  - 'intro': the ED intro (Call 0) gets every field above plus `texts`.
 *  - 'check_in': every other ED call (at home, in-ED) and ED texts get ONLY
 *    `texts`, so a check-in never moves the schedule's time or frequency.
 */
export function getEdContactPreferencesTool(variant: 'intro' | 'check_in'): ChatCompletionTool {
  const texts = {
    type: 'boolean',
    description:
      'false when the patient asks you NOT to text them (calls continue); true only if they say texts are fine again. Only when they said it.',
  };
  if (variant === 'intro') {
    const base = getContactPreferencesTool();
    const params = base.function.parameters as { type: string; properties: Record<string, unknown> };
    return {
      type: 'function',
      function: {
        ...base.function,
        description: `${base.function.description} If they ask you not to text them, record texts: false.`,
        parameters: { ...params, properties: { ...params.properties, texts } },
      },
    };
  }
  return {
    type: 'function',
    function: {
      name: RECORD_CONTACT_PREFERENCES_TOOL_NAME,
      description:
        'Record that the patient does not want text messages (texts: false), or that texts are fine again (texts: true). Calls continue either way. Call it as soon as they say it; never guess.',
      parameters: { type: 'object', properties: { texts }, required: ['texts'] },
    },
  };
}

/**
 * Write caseContext.contactPreferences.texts (F12), keeping every other key.
 * R2 P2-13: a legacy free-text caseContext (or JSON that is not an object) is
 * kept as `{ background: raw }`, the same rule writeContactTimingPrefs uses,
 * never wiped.
 */
export function writeTextsPreference(caseContext: string | null, texts: boolean, now: Date): string {
  let ctx: Record<string, unknown> = {};
  if (caseContext && caseContext.trim()) {
    try {
      const parsed = JSON.parse(caseContext);
      ctx =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { background: parsed };
    } catch {
      ctx = { background: caseContext };
    }
  }
  const prior =
    ctx.contactPreferences && typeof ctx.contactPreferences === 'object'
      ? (ctx.contactPreferences as Record<string, unknown>)
      : {};
  return JSON.stringify({ ...ctx, contactPreferences: { ...prior, texts, textsUpdatedAt: now.toISOString() } });
}

/**
 * R2 P2-13: the ED check-in form of the tool (getEdContactPreferencesTool
 * 'check_in') takes only `texts`. Accepts the chat and the realtime tool shape.
 */
export function isTextsOnlyContactPreferencesTool(
  tool: { name?: string; parameters?: unknown; function?: { name?: string; parameters?: unknown } } | undefined
): boolean {
  const name = tool?.function?.name ?? tool?.name;
  const parameters = (tool?.function?.parameters ?? tool?.parameters) as { properties?: Record<string, unknown> } | undefined;
  const keys = Object.keys(parameters?.properties ?? {});
  return name === RECORD_CONTACT_PREFERENCES_TOOL_NAME && keys.length === 1 && keys[0] === 'texts';
}

/** Only `texts` from the model's arguments (an ED check-in never moves the schedule), as the SMS path does. */
export function textsOnlyContactPreferenceArgs(functionArgs: string | object): { texts?: boolean } {
  let args: unknown = functionArgs;
  if (typeof functionArgs === 'string') {
    try {
      args = JSON.parse(functionArgs || '{}');
    } catch {
      args = {};
    }
  }
  const texts = args && typeof args === 'object' ? (args as { texts?: unknown }).texts : undefined;
  return typeof texts === 'boolean' ? { texts } : {};
}

export type ContactPreferencesToolResult = {
  status: 'recorded' | 'error';
  recorded: string[];
  scheduleChanges?: { rescheduled: number; cancelled: number };
  message: string;
};

export async function processContactPreferencesToolCall(
  patientId: string,
  functionArgs: string | object,
  deps: {
    applyToSchedule?: (patientId: string, prefs: ContactTimingPrefs) => Promise<{ rescheduled: number; cancelled: number }>;
    now?: () => Date;
  } = {}
): Promise<ContactPreferencesToolResult> {
  const args: any = typeof functionArgs === 'string' ? JSON.parse(functionArgs || '{}') : functionArgs ?? {};
  const now = deps.now?.() ?? new Date();
  const recorded: string[] = [];
  const update: ContactTimingPrefs = { source: 'call_0' };

  if (CHANNELS.includes(args.preferredChannel)) { update.preferredChannel = args.preferredChannel; recorded.push('preferredChannel'); }
  if (FREQUENCIES.includes(args.contactFrequency)) { update.contactFrequency = args.contactFrequency; recorded.push('contactFrequency'); }
  if (typeof args.preferredCallTime === 'string' && /^\d{1,2}:\d{2}$/.test(args.preferredCallTime.trim())) {
    update.preferredCallTime = args.preferredCallTime.trim(); recorded.push('preferredCallTime');
  } else if (TIMES.includes(args.preferredTimeOfDay)) {
    update.preferredTimeOfDay = args.preferredTimeOfDay;
    update.preferredCallTime = PREFERRED_TIME_OF_DAY_TO_HHMM[args.preferredTimeOfDay as PreferredTimeOfDay];
    recorded.push('preferredTimeOfDay');
  }
  if (args.numberConfirmed === true) { update.numberConfirmedAt = now.toISOString(); recorded.push('numberConfirmed'); }
  if (args.savedContact === true) { update.savedHeatherContactAt = now.toISOString(); recorded.push('savedContact'); }
  if (typeof args.note === 'string' && args.note.trim()) { update.note = args.note.trim().slice(0, 240); recorded.push('note'); }
  // ED pilot program (F12): "no texts" is its own store (caseContext.contactPreferences).
  const texts: boolean | null = typeof args.texts === 'boolean' ? args.texts : null;
  if (texts !== null) recorded.push(texts ? 'texts_allowed' : 'no_texts');

  if (recorded.length === 0) {
    return { status: 'error', recorded, message: 'Nothing to record — include at least one preference the patient actually answered.' };
  }
  if (!patientId) throw new Error('Missing patientId for record_contact_preferences');

  const patient = await patientRepository.findById(patientId);
  if (!patient) throw new Error('Patient not found');

  const timingRecorded = recorded.some((r) => r !== 'no_texts' && r !== 'texts_allowed');
  let merged = timingRecorded
    ? writeContactTimingPrefs(patient.caseContext ?? null, update, now)
    : (patient.caseContext ?? null);
  if (texts !== null) merged = writeTextsPreference(merged, texts, now);
  await patientRepository.updateCaseContext(patientId, merged ?? '{}');
  const prefs = readContactTimingPrefs(merged);

  try {
    const { appendContactEvent } = await import('../../scheduler/src/contact-outcome-log');
    await appendContactEvent({
      patientId,
      event: 'preference',
      preferredTime: prefs.preferredCallTime,
      note: `set via Call 0: ${recorded.join(', ')}`,
    });
  } catch {
    // best-effort logging
  }

  let scheduleChanges: { rescheduled: number; cancelled: number } | undefined;
  if (update.contactFrequency || update.preferredCallTime) {
    try {
      const apply =
        deps.applyToSchedule ??
        (async (pid: string, p: ContactTimingPrefs) => {
          const { applyContactPreferencesToPatientSchedule } = await import(
            '../../scheduler/src/apply-contact-preferences'
          );
          return applyContactPreferencesToPatientSchedule(pid, p, now);
        });
      scheduleChanges = await apply(patientId, prefs);
    } catch (error) {
      logger.error('Failed to apply contact preferences to the schedule (prefs were saved)', error, { patientId });
    }
  }

  logger.info('Contact preferences recorded', {
    callflowEvent: 'voice.contact_preferences.recorded',
    patientId,
    recorded,
    scheduleChanges,
  });

  return {
    status: 'recorded',
    recorded,
    scheduleChanges,
    message:
      `Recorded: ${recorded.join(', ')}.` +
      (scheduleChanges ? ` Schedule updated (${scheduleChanges.rescheduled} moved, ${scheduleChanges.cancelled} spaced out).` : '') +
      (texts === false
        ? ` No more texts will be sent; calls continue. Say: "Got it, no texts. I'll reach you by phone for the next check-ins."`
        : '') +
      ' Do not re-ask these.',
  };
}
