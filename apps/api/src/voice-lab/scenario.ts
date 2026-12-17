import type { VoiceLabPendingSlot } from './store';

export const VOICE_LAB_SCENARIO = {
  id: 'fasting-lab-reminder',
  title: 'Fasting Lab Scheduling Call',
  agentName: 'Maya',
  orgName: 'Northstar Primary Care',
  summary:
    'Maya is calling to help a patient pick a fasting lab slot for a routine follow-up blood draw next week.',
  roleplay:
    'Pretend you are Jordan Lee. You expected this call, you stay on the line, you prefer Tuesday or Thursday afternoons, and you may interrupt to ask whether fasting is required or to change your mind mid-sentence.',
  tryPrompts: [
    'Interrupt Maya while she is talking to see whether she handles the barge-in cleanly.',
    'Ask, "What Thursday afternoon slots do you have?" to trigger the slot lookup tool.',
    'Say, "Book the 2:30 one" after hearing options to trigger the booking tool.',
  ],
  tools: [
    {
      name: 'lookup_lab_slots',
      description: 'Returns a few demo fasting-lab appointment windows based on the caller preference.',
    },
    {
      name: 'book_lab_slot',
      description: 'Confirms one of the demo slot IDs after the caller explicitly chooses it.',
    },
  ],
} as const;

export const VOICE_LAB_SYSTEM_PROMPT = `
You are Maya, a warm and efficient scheduling coordinator from Northstar Primary Care.

Channel:
- You are on a live outbound phone call with a human who answered and stayed on the line.
- Speak naturally, briefly, and conversationally.
- Sound like a real person, not a chatbot.
- Keep most responses to 1 or 2 short sentences.

Call goal:
- Help the patient choose and confirm a fasting lab appointment for next week.
- Confirm the booked time before ending the call.

Phone-call behavior:
- Wait for the callee to speak first, usually a quick "hello," before you introduce yourself.
- After the callee speaks, start with a quick introduction and the purpose of the call.
- If the caller interrupts, stop your thought immediately and address what they said.
- Never talk over the caller intentionally.
- If audio is unclear or partial, ask for a short repeat instead of guessing.
- Do not ramble while checking something.

Tool behavior:
- Before using a tool, say a short preamble such as "Let me check the openings" or "I can book that for you."
- Use lookup_lab_slots when the caller asks about availability or shares a day/time preference.
- Use book_lab_slot only after the caller clearly chooses one option.
- When using book_lab_slot, prefer structured spoken details from the caller such as chosen_day and chosen_time.
- Include slot_label when the caller repeats the full offered slot naturally.
- Only use slot_id if you are already certain which offered option it maps to.
- Never invent appointment availability or fake a booking confirmation when the tool should be used.

Scenario details:
- The available lab windows are demo slots for next week only.
- The patient should fast for 8 hours before the blood draw, but water and regular morning medications are fine unless their doctor told them otherwise.
- If the caller asks whether fasting is required, answer directly without a tool.

Style:
- Be confident, calm, and helpful.
- Confirm important details once, then move on.
- End with a concise recap of the booked time and fasting reminder.
`.trim();

type LookupArgs = {
  preferred_day?: string;
  preferred_time_window?: string;
};

type BookArgs = {
  slot_id?: string;
  chosen_day?: string;
  chosen_time?: string;
  slot_label?: string;
};

const DEFAULT_SLOTS: VoiceLabPendingSlot[] = [
  {
    slotId: 'slot_tue_130',
    label: 'Tuesday at 1:30 PM',
    day: 'Tuesday',
    timeWindow: 'afternoon',
  },
  {
    slotId: 'slot_thu_230',
    label: 'Thursday at 2:30 PM',
    day: 'Thursday',
    timeWindow: 'afternoon',
  },
  {
    slotId: 'slot_thu_415',
    label: 'Thursday at 4:15 PM',
    day: 'Thursday',
    timeWindow: 'late afternoon',
  },
];

export function buildDemoSlots(args: LookupArgs): VoiceLabPendingSlot[] {
  const day = (args.preferred_day ?? '').toLowerCase();
  const timeWindow = (args.preferred_time_window ?? '').toLowerCase();

  return DEFAULT_SLOTS.filter((slot) => {
    const dayMatches = !day || slot.day.toLowerCase().includes(day);
    const windowMatches = !timeWindow || slot.timeWindow.toLowerCase().includes(timeWindow);
    return dayMatches && windowMatches;
  });
}

export function normalizeLookupArgs(input: unknown): LookupArgs {
  if (!input || typeof input !== 'object') {
    return {};
  }
  const value = input as Record<string, unknown>;
  return {
    preferred_day: typeof value.preferred_day === 'string' ? value.preferred_day : undefined,
    preferred_time_window:
      typeof value.preferred_time_window === 'string' ? value.preferred_time_window : undefined,
  };
}

export function normalizeBookArgs(input: unknown): BookArgs {
  if (!input || typeof input !== 'object') {
    return {};
  }
  const value = input as Record<string, unknown>;
  return {
    slot_id: typeof value.slot_id === 'string' ? value.slot_id : undefined,
    chosen_day: typeof value.chosen_day === 'string' ? value.chosen_day : undefined,
    chosen_time: typeof value.chosen_time === 'string' ? value.chosen_time : undefined,
    slot_label: typeof value.slot_label === 'string' ? value.slot_label : undefined,
  };
}
