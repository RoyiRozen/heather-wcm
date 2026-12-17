/**
 * Puts the patient's first name into an outbound text's opening greeting.
 * Shared by the protocol executor and the campaign executor so both texts
 * read the same.
 *
 * - `{firstName}` tokens are filled in, and a template that names the patient
 *   itself is otherwise left alone (no second name after "Hi").
 * - A leading "Hi" / "Hello" / "Hey" gets the name, keeping the template's own
 *   punctuation: "Hi, this is..." → "Hi Maria, this is...". Before this, the
 *   comma was left behind and patients got "Hi Maria! , this is...".
 */
export function personalizeGreeting(message: string, firstName: string | null | undefined): string {
  const name = firstName?.trim();
  if (!name) return message;

  if (message.includes('{firstName}')) {
    return message.replace(/\{firstName\}/g, name);
  }

  return message.replace(
    /^(Hi|Hello|Hey)([,!])?\s*/i,
    (_match, greeting: string, punctuation?: string) => `${greeting} ${name}${punctuation ?? '!'} `
  );
}
