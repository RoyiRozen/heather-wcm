/**
 * What the patient reads or hears from a symptom check (sibling section 2.4),
 * composed only from fixed lines in clinical/symptom_checks.v1.json, the
 * chest source, and (ED YELLOW, program delta 5.2) WS-B's where-to-go line.
 * Pure: the caller passes the resolver's result in.
 *
 *   - asking: an empathy line, then the fixed question (a first text carries
 *     its own empathy and, by text only, its 911 line: D3);
 *   - RED: one sentence of why, then 911 (texts: the text line; calls: the
 *     model says today's emergency script, in the ED the nurse script);
 *   - YELLOW: why, the lane's next step (ED: the where-to-go line; HF: "I've
 *     let your care team know"), then the safety line in its exact words;
 *   - GREEN: why (never from the negative work-up), the follow-up line when
 *     the conversation has one, then the safety line.
 * Texts write "911"; calls say "nine-one-one" (the chest source's calls lines
 * already say "9-1-1", which the realtime voice reads correctly).
 */
import type { Bilingual, Lang, SymptomChannel, SymptomCheckConfig, SymptomFamily, SymptomLane, SymptomSetting, Tier } from './types';

export interface PlaceLine {
  /** The where-to-go line for this sign (WS-B resolveForConversation), in the patient's language. */
  line: string;
  destination: 'call_911' | 'go_to_er' | 'call_ed_follow_up_office' | 'call_regular_doctor' | 'expected';
  /** The language the line is in (default: the conversation's). */
  lang?: Lang;
}

const pick = (b: Bilingual, lang: Lang): string => (lang === 'es' ? b.es : b.en);

/** The next question, as it goes out (by text: one question per text). */
export function questionLine(
  config: SymptomCheckConfig,
  family: SymptomFamily,
  questionId: string,
  i: { lang: Lang; reask?: boolean }
): string {
  const q = config.families[family].questions[questionId];
  if (!q) return '';
  const text = pick(q.text, i.lang);
  if (i.reask) return `${pick(config.lines.reaskPrefix, i.lang)} ${text}`;
  if (q.firstText) return text;
  return `${pick(config.lines.empathy, i.lang)} ${text}`;
}

/** The safety line for a family and channel (calls say 9-1-1, texts write 911). */
export function safetyLine(config: SymptomCheckConfig, family: SymptomFamily, channel: SymptomChannel, lang: Lang): string {
  const lines = config.families[family].safetyLine;
  return pick(channel === 'sms' ? lines.sms : lines.voice, lang);
}

export interface DecisionLinesInput {
  family: SymptomFamily | 'floor';
  tier: Tier;
  why: Bilingual | null;
  lane: SymptomLane;
  setting: SymptomSetting;
  channel: SymptomChannel;
  lang: Lang;
  /** ED YELLOW: the where-to-go line (WS-B). */
  place?: PlaceLine | null;
  /** GREEN: one sentence about their follow-up plan, from their own papers, when known. */
  followUpLine?: string | null;
}

/**
 * The fixed text for a decision. For calls this is what the tool result tells
 * Heather to say; for texts it is the reply itself (the CHECK OVERRIDE).
 */
export function decisionLines(config: SymptomCheckConfig, i: DecisionLinesInput): string {
  const why = i.why ? pick(i.why, i.lang) : '';
  const parts: string[] = [];
  if (why) parts.push(why);
  if (i.setting === 'in_ed') {
    if (i.tier === 'red') parts.push(pick(config.lines.inEdNow, i.lang));
    else if (i.tier === 'yellow') parts.push(i.place?.line ?? pick(config.lines.inEdNow, i.lang));
    else parts.push(pick(config.lines.inEdBeforeYouGo, i.lang));
    return parts.join(' ');
  }
  if (i.tier === 'red') {
    parts.push(i.channel === 'sms' ? pick(config.lines.textRed, i.lang) : sayNineOneOne(pick(config.lines.textRed, i.lang), i.lang));
    return parts.join(' ');
  }
  const family = i.family === 'floor' ? null : i.family;
  if (i.tier === 'yellow') {
    if (i.lane === 'ed') {
      // ED_WHERE_TO_GO off (no place): WS-B's switch-off contract keeps today's doctor's office line.
      parts.push(i.place?.line ?? pick(config.lines.edDoctorToday ?? config.lines.edOfficeToday, i.lang));
    } else {
      parts.push(pick(config.lines.careTeamLetKnow, i.lang));
    }
    // A place that already says to call 911 or go to the ER now needs no contingent line after it.
    const urgentPlace = i.place?.destination === 'call_911' || i.place?.destination === 'go_to_er';
    if (family && !urgentPlace) parts.push(safetyLine(config, family, i.channel, i.lang));
    return parts.join(' ');
  }
  // GREEN.
  if (i.followUpLine) parts.push(i.followUpLine);
  else parts.push(pick(config.lines.careTeamNoted, i.lang));
  if (family) parts.push(safetyLine(config, family, i.channel, i.lang));
  return parts.join(' ');
}

/** "call 911" as a call says it. */
export function sayNineOneOne(text: string, lang: Lang): string {
  return text.replace(/\b911\b/g, lang === 'es' ? 'nueve-uno-uno' : 'nine-one-one');
}

/**
 * The unresolved text (C23, C24): the family's lead, then the lane's tail. On
 * the ED lane the tail is the where-to-go line (program delta 5.2); when that
 * line already sends them to 911 or the ER now, the lead's own contingent 911
 * sentence is dropped so the text never says two different things.
 */
export function unresolvedLines(
  config: SymptomCheckConfig,
  i: { family: SymptomFamily; lane: SymptomLane; lang: Lang; place?: PlaceLine | null }
): string {
  const family = config.families[i.family];
  const lead = pick(family.unresolvedText.lead, i.lang);
  if (i.lane === 'ed' && i.place) {
    const urgentPlace = i.place.destination === 'call_911' || i.place.destination === 'go_to_er';
    if (urgentPlace) {
      const opener = lead.split(/(?<=\.)\s+/)[0];
      return `${opener} ${i.place.line}`;
    }
    return `${lead} ${i.place.line}`;
  }
  const tailKey = family.unresolvedText.tail[i.lane];
  const tail = tailKey ? pick(config.lines[tailKey], i.lang) : '';
  return [lead, tail].filter(Boolean).join(' ');
}
