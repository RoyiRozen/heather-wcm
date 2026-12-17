/**
 * Voice developer mode (FEATURE_VOICE_DEV_MODE) — shared constants.
 *
 * Entered mid-call by a developer speaking an override phrase (see
 * `../asr/dev-mode-trigger`). While active, Heather is told she is talking to a
 * developer and is given the `dev_inspect` tool to answer debugging questions
 * with real, grounded data. Everything here is inert unless the flag is on AND
 * the session is in dev mode — a real patient can never reach it.
 */

export const DEV_INSPECT_TOOL_NAME = 'dev_inspect';

/**
 * Realtime tool schema, matching the shape produced by `buildRealtimeTools`
 * (`{ type: 'function', name, description, parameters }`). Appended to the live
 * tool set ONLY while dev mode is active.
 */
export const DEV_INSPECT_TOOL = {
  type: 'function' as const,
  name: DEV_INSPECT_TOOL_NAME,
  description:
    'Developer debugging tool (developer mode only). Returns a real, grounded snapshot of your current state for the CURRENT patient only: injected chart context, database values (latest weight, medications, care stage), open escalations, the call agenda/topic coverage, and memory. Use it to answer a developer\'s questions accurately instead of guessing. Never use it for the patient.',
  parameters: {
    type: 'object' as const,
    properties: {
      section: {
        type: 'string',
        enum: ['context', 'db', 'agenda', 'escalations', 'memory', 'all'],
        description: 'Which slice of state to return. Defaults to "all".',
      },
    },
    required: [] as string[],
  },
};

/** Sections dev_inspect can return; keep in sync with the tool schema enum. */
export type DevInspectSection = 'context' | 'db' | 'agenda' | 'escalations' | 'memory' | 'all';

/** Injected into the live session instructions while dev mode is active. */
export const VOICE_DEV_MODE_DIRECTIVE = `=== DEVELOPER MODE (ACTIVE) ===
You are now speaking with a DEVELOPER who is debugging you, NOT the patient. This mode was unlocked with an override phrase and is used off-call for engineering.
- Answer their questions about your own behavior plainly and technically. It is fine to step out of the care-companion role and discuss your prompts, tools, data, and reasoning.
- For ANY value you report (a weight, a medication, an escalation, an agenda topic, a memory item), call the dev_inspect tool to fetch the REAL current data, read it back, and state exactly where it comes from — the injected chart context, a specific tool result (name the tool), or the live database. Do not guess. If dev_inspect does not have something, say so plainly.
- When asked WHY you did something, explain your actual reasoning and which instruction or criterion drove it.
- When asked what tools you have used this call, report them and what they returned.
- Do NOT do any of this for the patient. If a normal patient turn resumes, just continue the check-in normally. Reveal internals ONLY while developer mode is active; it ends when the developer speaks the exit phrase.`;
