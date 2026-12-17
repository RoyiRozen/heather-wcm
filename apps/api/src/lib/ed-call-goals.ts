/**
 * A touchpoint's own goals on an ED phone call (Oct 15, 2026).
 *
 * The protocol executor sends each touchpoint's goals (the preset's
 * `promptOverride`, else "Purpose: …") as `callGuidance`. The HF phone prompt
 * reads it; the ED composite never did, so every at-home ED call ran the same
 * generic plan and the Day 1 / Day 2 / Day 5 / Day 7 goals the presets carry
 * never reached Heather. They now ride the composite as session-specific
 * context, before the at-home order rule (which says the goals are a checklist,
 * not an order, and overrides their identity and survey items).
 *
 * Guidance can also come from staff free text (Initiate call), a campaign, or a
 * patient wrongly enrolled on an HF preset. HF content on an ED call is the
 * Sept 28 leak all over again, so guidance with any HF marker is dropped whole;
 * the caller logs which marker (never the text).
 */

const HF_GUIDANCE_MARKERS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'heart failure', pattern: /heart[\s-]failure/i },
  { name: 'HF', pattern: /\bHF\b/ },
  { name: 'care managers', pattern: /\bJeanette\b|\bcare managers?\b/i },
  { name: 'weight', pattern: /\bdaily weights?\b|\bweigh-?ins?\b|\bweight\s*\+\s*trend\b|\bpounds overnight\b/i },
  { name: 'fluids and salt', pattern: /\bfluids?\s*\/\s*salt\b|\bfluid (?:goal|restriction|limit)s?\b|\bsodium\b/i },
  { name: 'GDMT', pattern: /\bGDMT\b/ },
  { name: 'tele-paramedicine', pattern: /tele-?paramedicine/i },
  { name: 'since you got home', pattern: /since you got home/i },
  { name: 'Yellow sign', pattern: /\bYellow sign\b/ },
  { name: 'focus points', pattern: /THIS CALL'S FOCUS POINTS/ },
];

export interface EdCallGoals {
  /** The goals to render, when there are any and they carry no HF content. */
  text?: string;
  /** The HF marker that got the guidance dropped. */
  droppedFor?: string;
}

export function edCallGoalsFromGuidance(guidance: string | null | undefined): EdCallGoals {
  const text = guidance?.trim();
  if (!text) return {};
  const hit = HF_GUIDANCE_MARKERS.find((marker) => marker.pattern.test(text));
  return hit ? { droppedFor: hit.name } : { text };
}
