/**
 * In-call texting (2026-11-22): Heather texts the phone the patient is on, in
 * the middle of a live call, when they ask ("can you text me that number?").
 *
 * Royi's Nov 22 /try Day 2 call: asked to text the follow-up office number,
 * Heather said "I can't send a text from here" and read it out. She had no
 * tool for it, and the heart failure prompt still says she cannot text.
 *
 * Pure: the tool schema, the checks a text must pass, the prompt block and the
 * one HF line swap. The side effects (who is on the line, Twilio, the thread
 * row) live in apps/api/src/lib/in-call-text/.
 *
 * Rules a text must pass (prepareInCallText):
 *   - not empty, at most IN_CALL_TEXT_MAX_CHARS once tidied;
 *   - no links;
 *   - every phone number in it is on this call's list of numbers Heather may
 *     give (the ED numbers block), or 911 / Poison Control. A call with no
 *     list (heart failure today) can text words but no other phone number.
 * Em dashes become commas and curly quotes straight ones (plain SMS text).
 */
import { HF_CHANNEL_CONSENT_EN, HF_CHANNEL_CONSENT_ES } from '../../../models/src/hf-system-prompt';
import { FIXED_NUMBERS, findUnlistedNumbers } from '../where-to-go';
import { IN_CALL_TEXT_MAX_CHARS } from './settings';

export const SEND_TEXT_MESSAGE_TOOL_NAME = 'send_text_message';

export type InCallTextLanguage = 'en' | 'es';

/** Realtime tool shape (same as every other voice tool). */
export interface InCallTextRealtimeTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const SEND_TEXT_MESSAGE_REALTIME_TOOL: InCallTextRealtimeTool = {
  type: 'function',
  name: SEND_TEXT_MESSAGE_TOOL_NAME,
  description:
    'Text the patient right now, at the phone they are on, while the call goes on. Use it when they ask you to text them something, or after they say yes to your offer to text it. Only say it was sent after this returns status "sent"; otherwise give the information out loud.',
  parameters: {
    type: 'object',
    properties: {
      message: {
        type: 'string',
        description:
          "The text, in the patient's language: one to three short, plain sentences, at most 320 characters. Only what they asked for. A phone number goes in only from the numbers you may give on this call, written exactly as listed, with who it is for. No links.",
      },
    },
    required: ['message'],
  },
};

export type InCallTextRefusal = 'empty' | 'too_long' | 'has_link' | 'number_not_on_list';

export type PreparedInCallText = { ok: true; body: string } | { ok: false; reason: InCallTextRefusal };

const LINK_RE = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|org|net|gov|edu|io|ai|us|info|health)\b/i;

/** Plain SMS text: em dashes to commas, en dashes to hyphens, straight quotes, tidy spaces. */
export function tidyInCallText(raw: string): string {
  return raw
    .replace(/\s*—\s*/g, ', ')
    .replace(/–/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/,\s*,/g, ',')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The text exactly as it will be sent, or why it cannot be. `allowedNumbers` is
 * this call's list of numbers Heather may give (empty when the call has none);
 * 911 and Poison Control are always allowed.
 */
export function prepareInCallText(
  message: unknown,
  allowedNumbers: ReadonlyArray<{ phone: string }>
): PreparedInCallText {
  const body = tidyInCallText(typeof message === 'string' ? message : '');
  if (!body) return { ok: false, reason: 'empty' };
  if (body.length > IN_CALL_TEXT_MAX_CHARS) return { ok: false, reason: 'too_long' };
  if (LINK_RE.test(body)) return { ok: false, reason: 'has_link' };
  const allowed = [...allowedNumbers, { phone: FIXED_NUMBERS.poisonControl }, { phone: FIXED_NUMBERS.nineOneOne }];
  if (findUnlistedNumbers(body, allowed, 'in_call_text').length > 0) return { ok: false, reason: 'number_not_on_list' };
  return { ok: true, body };
}

/** What a refusal tells Heather to do (model-facing, never sent to the patient). */
export const IN_CALL_TEXT_REFUSAL_GUIDANCE: Record<string, string> = {
  empty: 'The text was empty. Write what they asked for and try again.',
  too_long: 'That text is too long. Send a shorter one with only what they asked for.',
  has_link: 'Texts cannot carry links. Send it without the link, or say it out loud.',
  number_not_on_list:
    'A phone number in that text is not one you may give on this call, so it was not sent. Use only a number from your list, written exactly as listed, or tell them where to find it.',
  identity_not_verified: 'Confirm who you are speaking with before texting them anything.',
  limit_reached: 'You have already sent the most texts allowed on one call. Give the information out loud.',
  opted_out: 'They have opted out of texts, so nothing was sent. Give the information out loud.',
  no_texts: 'They asked not to get texts, so nothing was sent. Give the information out loud.',
  contact_refused: 'Texts to this patient are stopped right now, so nothing was sent. Give the information out loud.',
  send_failed: 'The text did not go through. Say so plainly and give the information out loud.',
  send_uncertain:
    'The text could not be confirmed. Say it may not have gone through and give the information out loud.',
  not_available: 'You cannot text on this call. Give the information out loud.',
};

/** The model-facing note after a text went out. */
export const IN_CALL_TEXT_SENT_GUIDANCE =
  'The text is on its way to the phone they are on. Tell them in a few words; do not read it all out again unless they ask.';

const BLOCK = {
  en: `=== TEXTING THEM DURING THIS CALL ===
- You can text the phone they are on right now with send_text_message. The call goes on while it sends.
- When they ask you to text them something ("can you text me that number?"), send it. When you give them a phone number or their follow-up details, you may offer once: "Would you like me to text that to you?"
- Put in only what they asked for, in short plain words. A phone number goes in only from the numbers you may give on this call, exactly as written, with who it is for. No links.
- Say it is on its way only after the tool says it was sent. If it was not sent, say so plainly and give them the information out loud.
- Never text anyone else, and never promise a text later.`,
  es: `=== MENSAJES DE TEXTO DURANTE ESTA LLAMADA ===
- Puede enviar un mensaje de texto al teléfono en el que está ahora con send_text_message. La llamada sigue mientras se envía.
- Cuando le pida que le mande algo por texto ("¿me puede mandar ese número por texto?"), envíelo. Cuando le dé un número de teléfono o los datos de su cita de seguimiento, puede ofrecerlo una vez: "¿Quiere que se lo mande por texto?"
- Ponga solo lo que pidió, en palabras cortas y sencillas. Un número de teléfono va solo si es uno de los números que puede dar en esta llamada, escrito exactamente igual, con para quién es. Sin enlaces.
- Diga que va en camino solo después de que la herramienta diga que se envió. Si no se envió, dígalo con claridad y dele la información en voz alta.
- Nunca mande textos a otra persona y nunca prometa un texto para después.`,
} as const;

/** The HF "you cannot text" block, as it reads on a call that can text. */
const HF_CHANNEL_CONSENT_CAN_TEXT = {
  en: `=== TEXTS / REMINDERS (capability limits) ===
- You CAN text the phone they are on right now with send_text_message (see TEXTING THEM DURING THIS CALL). You cannot set reminders yourself.
- If the patient asks for a reminder: be honest and warm, and note the request for the care team (it will be included in the summary they receive).
- If what they really want is a follow-up phone call at a specific time, use the callback / scheduling flow instead (that you CAN do).
- Never read out links.`,
  es: `=== TEXTOS / RECORDATORIOS (límites de capacidad) ===
- SÍ puedes enviar un mensaje de texto al teléfono en el que está ahora con send_text_message (ver MENSAJES DE TEXTO DURANTE ESTA LLAMADA). No puedes programar recordatorios por tu cuenta.
- Si el paciente pide un recordatorio: sé honesta y cálida, y anota la petición para el equipo (se incluirá en el resumen que reciben).
- Si lo que realmente quiere es una llamada de seguimiento a cierta hora, usa el flujo de devolución de llamada / agendado (eso SÍ lo puedes hacer).
- Nunca leas enlaces.`,
} as const;

export function inCallTextPromptBlock(language: InCallTextLanguage): string {
  return BLOCK[language];
}

/**
 * The call's instructions as they read with texting on: the HF "you cannot
 * text" block (either language, wherever it appears) swapped for the can-text
 * one, then the texting block appended. Instructions without the HF block only
 * gain the appended block.
 */
export function applyInCallTextPrompt(instructions: string, language: InCallTextLanguage): string {
  const swapped = instructions
    .split(HF_CHANNEL_CONSENT_EN)
    .join(HF_CHANNEL_CONSENT_CAN_TEXT.en)
    .split(HF_CHANNEL_CONSENT_ES)
    .join(HF_CHANNEL_CONSENT_CAN_TEXT.es);
  return `${swapped}\n\n${inCallTextPromptBlock(language)}`;
}

/**
 * The live session directives with texting on: the tool appended once (it is
 * always registered so the list does not change at identity; the handler
 * refuses before verification) and, after identity, the prompt changes. Pure.
 */
export function applyInCallTextToDirectives<D extends { instructions: string; tools: ReadonlyArray<{ name: string }> }>(
  directives: D,
  options: { identityVerified: boolean; language: InCallTextLanguage }
): D {
  const hasTool = directives.tools.some((tool) => tool.name === SEND_TEXT_MESSAGE_TOOL_NAME);
  return {
    ...directives,
    tools: hasTool ? directives.tools : [...directives.tools, SEND_TEXT_MESSAGE_REALTIME_TOOL],
    instructions: options.identityVerified
      ? applyInCallTextPrompt(directives.instructions, options.language)
      : directives.instructions,
  };
}
