/**
 * What the voice router may log about a tool call's arguments (R2 P1-11).
 *
 * "Function call received" used to log the first 200 characters of every
 * tool's arguments. Several tools carry the patient's own words verbatim (the
 * study answers in record_study_assessment_item, check_symptom and
 * assess_ed_symptom patientWords, log_teach_back_result patientWords,
 * create_escalation patientMessage, log_symptom_report patientWords, a
 * contact-preferences note), and patient words never go to logs. Any tool
 * whose arguments hold one of those fields logs only its argument names;
 * every other tool logs exactly as before. Pure.
 */

/** Argument fields that hold what the patient said (or free text about them). */
export const VERBATIM_ARGUMENT_KEYS: ReadonlySet<string> = new Set([
  'words',
  'patientWords',
  'patientMessage',
  'patientQuote',
  'quote',
  'reasonDetail',
  'note',
  'detail',
  'barrierDetail',
  'assessmentAnswers',
  'evidence',
  'transcript',
]);

/**
 * Tools whose arguments are never logged at all (their whole payload is the
 * patient's question). ask_care_manager (live call supervision) is listed for
 * defense in depth: it runs on the third-party bridge, which never logs tool
 * arguments, but this shared contract must cover it if it is ever routed here.
 */
export const NEVER_LOGGED_ARGUMENT_TOOLS: ReadonlySet<string> = new Set([
  'record_study_assessment_item',
  'check_symptom',
  'ask_care_manager',
  // In-call texting: the text itself (phone numbers, follow-up details).
  'send_text_message',
]);

export type ToolArgumentLog = { arguments: string } | { argumentKeys: string[] } | Record<string, never>;

export function toolArgumentsForLog(functionName: string, argumentsJson: string): ToolArgumentLog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    parsed = undefined;
  }
  const keys = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed as Record<string, unknown>) : null;
  if (NEVER_LOGGED_ARGUMENT_TOOLS.has(functionName)) return keys ? { argumentKeys: keys } : {};
  if (keys && keys.some((key) => VERBATIM_ARGUMENT_KEYS.has(key))) return { argumentKeys: keys };
  return { arguments: argumentsJson.substring(0, 200) };
}

/**
 * A tool result as the router may log it: the same fields replaced by
 * "[redacted]" at any depth (a create_escalation result echoes patientMessage,
 * a symptom result can carry the patient's quote). Everything else is kept, so
 * the log line still shows status, tier and ids.
 */
export function toolResultForLog(result: unknown, depth = 0): unknown {
  if (depth > 6 || result === null || typeof result !== 'object') return result;
  if (Array.isArray(result)) return result.map((item) => toolResultForLog(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
    out[key] = VERBATIM_ARGUMENT_KEYS.has(key) && value !== null && value !== undefined ? '[redacted]' : toolResultForLog(value, depth + 1);
  }
  return out;
}
