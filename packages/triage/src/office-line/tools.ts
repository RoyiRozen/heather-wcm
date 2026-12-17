/**
 * The one tool office calls add (OFFICE_PHONE_NAV_MODE=on only; with the
 * setting off the voice session keeps exactly report_call_outcome + end_call).
 * The voice model uses it only when a PERSON asks Heather to press a key; menus
 * are navigated by the server.
 */
export const PRESS_KEYS_TOOL = {
  type: 'function' as const,
  name: 'press_keys',
  description:
    'Press phone keys, only when the person you are talking to asks you to (for example "press 1 to accept"). Never for patient details such as a date of birth or a phone number.',
  parameters: {
    type: 'object',
    properties: {
      keys: { type: 'string', description: 'The keys to press: digits 0-9, * or #. Usually one key.' },
      reason: { type: 'string', description: 'What the person asked for, in a few words.' },
    },
    required: ['keys'],
  },
};
