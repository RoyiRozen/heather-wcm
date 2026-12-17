/**
 * Shape of a structured continuity note.
 *
 * The prose summary alone could not tell Heather WHEN to raise something. She
 * either front-loaded everything ("you mentioned an insurance problem…" as her
 * second sentence) or waited to be asked. Tagging each carried-over item with the
 * protocol topic it belongs to lets the prompt say "raise this when you reach
 * that step", which is an instruction the model can actually follow.
 *
 * Lives in storage rather than triage because both the writer (last-call summary
 * generation) and the readers (voice prompt, dev test lab) need it, and neither
 * should depend on the other.
 */

/**
 * Topics correspond to steps of the check-in, in the order Heather covers them.
 * `misc` is the deliberate escape hatch: anything that does not belong to a step
 * — mood, family, transport, a question she could not answer — is held until the
 * whole protocol is done, just before wrap-up, so it never derails the clinical
 * agenda.
 */
export const CALL_SUMMARY_TOPICS = [
  'symptoms',
  'weight',
  'medications',
  'appointments',
  'fluids_sodium',
  'misc',
] as const;

export type CallSummaryTopic = (typeof CALL_SUMMARY_TOPICS)[number];

/** Cap on carried-forward education topics, so history cannot crowd the prompt. */
export const MAX_EDUCATION_TOPICS = 8;

export interface CallSummaryItem {
  topic: CallSummaryTopic;
  /** One short sentence, in Heather's own words, about what happened last call. */
  detail: string;
  /**
   * True when this was left hanging and needs following up on THIS call — a
   * barrier, a problem the patient was going to sort out, a question that went
   * unanswered. False for context worth knowing but needing no action.
   */
  openLoop: boolean;
}

export interface StructuredCallSummary {
  items: CallSummaryItem[];
  /**
   * What Heather TAUGHT the patient on that call (MED-34).
   *
   * Memory recorded only what the patient said, never what Heather explained —
   * so she re-delivered the same teaching verbatim every call, and no one could
   * tell whether a patient had ever been told why daily weights matter. Clinical
   * review called this the central gap: "we're gathering information but we're
   * not giving any information."
   *
   * Short topic labels, not the teaching text — "why daily weights matter",
   * "how to read a food label for sodium". The next call uses these to build on
   * what was covered instead of repeating it.
   *
   * Optional: rows written before this existed simply have no education history,
   * which reads as "nothing taught yet" and is the correct default.
   */
  educationGiven?: string[];
}

export function isCallSummaryTopic(value: unknown): value is CallSummaryTopic {
  return (
    typeof value === 'string' && (CALL_SUMMARY_TOPICS as readonly string[]).includes(value)
  );
}

/**
 * Parse whatever is stored in the `structured` column back into a usable note.
 * Tolerant on purpose: this is model-produced JSON persisted over time, so a
 * malformed or partially-shaped row degrades to "no structured items" and the
 * caller falls back to the prose summary rather than throwing mid-call.
 */
export function parseStructuredCallSummary(raw: unknown): StructuredCallSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const items = (raw as { items?: unknown }).items;

  const parsed: CallSummaryItem[] = [];
  if (Array.isArray(items)) {
    for (const entry of items) {
      if (!entry || typeof entry !== 'object') continue;
      const { topic, detail, openLoop } = entry as Record<string, unknown>;
      if (!isCallSummaryTopic(topic)) continue;
      if (typeof detail !== 'string' || !detail.trim()) continue;
      parsed.push({ topic, detail: detail.trim(), openLoop: openLoop === true });
    }
  }

  // Education topics taught last call (MED-34). Deduplicated and capped so a
  // long history cannot crowd out the rest of the prompt.
  const rawEducation = (raw as { educationGiven?: unknown }).educationGiven;
  const educationGiven = Array.isArray(rawEducation)
    ? [
        ...new Set(
          rawEducation
            .filter((topic): topic is string => typeof topic === 'string' && topic.trim().length > 0)
            .map((topic) => topic.trim())
        ),
      ].slice(0, MAX_EDUCATION_TOPICS)
    : [];

  // A call that taught something but carried nothing forward still has memory
  // worth keeping, so education alone is enough to produce a summary.
  if (parsed.length === 0 && educationGiven.length === 0) return null;
  return {
    items: parsed,
    ...(educationGiven.length > 0 ? { educationGiven } : {}),
  };
}
