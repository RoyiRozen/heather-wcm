/**
 * The wound facts a wound care call may speak from (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * Pure: reads the patient's caseContext (enrollment "Wound details" plus an
 * uploaded discharge summary) and returns `WoundCareFacts`. Nothing is
 * inferred or defaulted to a clinical value; a missing field stays undefined
 * and the prompt says "Not documented".
 *
 * Where each fact comes from, first match wins:
 *   wound type / diabetes / location   caseContext.wound (the enrollment form)
 *   baseline                           dischargeSummary.baselineAtDischarge, then
 *                                      the "How your leg looked when you left"
 *                                      section of the instructions text
 *   wound doctor                       dischargeSummary.woundPhysicianForConcerns,
 *                                      then the follow-up row matching /wound/i
 *   follow-ups                         every structured follow-up, not only the first;
 *                                      booked = an explicit flag/status, or a real
 *                                      date AND a time on the paperwork
 *   instructions                       the verbatim uploaded document
 *                                      (dischargeSummary.rawText / caseContext.rawDocument),
 *                                      then dischargeSummary.dischargeInstructions, then
 *                                      caseContext.dischargeInstructions, then
 *                                      caseContext.providerDischargeInstructions
 *
 * Why the raw document first: the upload parser rebuilds dischargeInstructions
 * as "Instruction: …" lines, which drops the "How your leg looked when you
 * left" section and the dressing steps' wording. The wound call's instructions
 * block is labelled verbatim, so it reads the document itself when one exists.
 */
import type { WoundCareFacts, WoundFollowUp } from '../wound-pathway-types';
import { parseCaseContextObject, parseWoundDetails } from './wound-details';

export const WOUND_INSTRUCTIONS_MAX_CHARS = 6000;
export const WOUND_INSTRUCTIONS_SEE_WORKUP = '(see the documented ED workup above)';

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const out = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
    return out.length > 0 ? out : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const out = value
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*[-•*]\s*/, '').trim())
      .filter(Boolean);
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

const BASELINE_HEADING = /^\s*how your (leg|foot|wound|sore|legs|feet)\s+looked when you left\b/i;

/**
 * The bullet lines under a "How your leg looked when you left" heading, up to
 * the first line that is neither a bullet nor blank-then-bullet.
 */
export function parseBaselineSection(text: string | undefined): string[] | undefined {
  if (!text) return undefined;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => BASELINE_HEADING.test(line));
  if (start < 0) return undefined;
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const bullet = /^\s*[-•*]\s+(.*\S)\s*$/.exec(line);
    if (bullet) {
      out.push(bullet[1]);
      continue;
    }
    if (!line.trim() && out.length === 0) continue;
    break;
  }
  return out.length > 0 ? out : undefined;
}

const BOOKED_STATUSES = new Set(['booked', 'scheduled', 'confirmed']);

function toFollowUp(row: Dict, dischargeYear: number | null): WoundFollowUp {
  const type = firstString(row.type, row.specialty);
  const provider = firstString(row.provider);
  const location = firstString(row.location);
  const date = firstString(row.date);
  const time = firstString(row.time);
  const when = [date, time].filter(Boolean).join(', ') || undefined;
  const isWoundCenter = [row.type, row.specialty, row.provider, row.location].some(
    (v) => typeof v === 'string' && /wound/i.test(v)
  );
  const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';

  let at: string | undefined;
  const explicit = firstString(row.at, row.datetime, row.dateTime);
  if (explicit && !Number.isNaN(Date.parse(explicit))) {
    at = new Date(explicit).toISOString();
  } else if (date && dischargeYear) {
    // "Tue Sep 29" + "9:30 AM" with no year: borrow the discharge year. Only a
    // real date parses; "within 2 to 3 days" stays undefined.
    const candidate = Date.parse(`${date.replace(/^[A-Za-z]{3,9},?\s+/, '')} ${dischargeYear} ${time ?? ''}`.trim());
    if (!Number.isNaN(candidate)) at = new Date(candidate).toISOString();
  }

  // A visit the paperwork gives a real date AND a time for is an actual
  // appointment; "within 2 to 3 days" is not.
  const booked = row.booked === true || BOOKED_STATUSES.has(status) || (Boolean(at) && Boolean(time));

  return {
    label: type ?? 'Follow-up',
    ...(provider ? { provider } : {}),
    ...(when ? { when } : {}),
    ...(location ? { location } : {}),
    ...(firstString(row.phone) ? { phone: firstString(row.phone) } : {}),
    booked,
    isWoundCenter,
    ...(at ? { at } : {}),
  };
}

function toPhysician(value: unknown): WoundCareFacts['woundPhysician'] {
  if (typeof value === 'string' && value.trim()) return { name: value.trim() };
  if (!isDict(value)) return undefined;
  const name = firstString(value.name, value.provider);
  if (!name) return undefined;
  const place = firstString(value.place, value.location);
  const phone = firstString(value.phone);
  return { name, ...(place ? { place } : {}), ...(phone ? { phone } : {}) };
}

export function buildWoundCareFacts(input: {
  caseContext: unknown;
  /** The documented workup string already rendered in the ED fact block. */
  workupSummary?: string;
  /** The next pending touchpoint, formatted patient-local. */
  nextContact?: string;
}): WoundCareFacts {
  const ctx = parseCaseContextObject(input.caseContext);
  const summary: Dict = isDict(ctx.dischargeSummary) ? ctx.dischargeSummary : {};
  const details = parseWoundDetails(ctx) ?? {};

  const instructionsRaw = firstString(
    summary.rawText,
    ctx.rawDocument,
    summary.dischargeInstructions,
    ctx.dischargeInstructions,
    ctx.providerDischargeInstructions
  );
  let instructionsText: string | undefined;
  if (instructionsRaw) {
    instructionsText =
      input.workupSummary && instructionsRaw === input.workupSummary.trim()
        ? WOUND_INSTRUCTIONS_SEE_WORKUP
        : instructionsRaw.slice(0, WOUND_INSTRUCTIONS_MAX_CHARS);
  }

  const baseline =
    stringList(summary.baselineAtDischarge) ??
    stringList(ctx.baselineAtDischarge) ??
    parseBaselineSection(instructionsRaw);

  const dischargeDate = firstString(ctx.dischargeDate, summary.dischargeDate);
  const dischargeYear = dischargeDate && !Number.isNaN(Date.parse(dischargeDate)) ? new Date(dischargeDate).getUTCFullYear() : null;
  const structured = (Array.isArray(summary.followUpsStructured)
    ? summary.followUpsStructured
    : Array.isArray(ctx.followUpsStructured)
      ? ctx.followUpsStructured
      : []
  ).filter(isDict);
  const followUps = structured.map((row) => toFollowUp(row, dischargeYear));

  const woundRow = followUps.find((f) => f.isWoundCenter);
  const woundPhysician =
    toPhysician(summary.woundPhysicianForConcerns) ??
    toPhysician(ctx.woundPhysicianForConcerns) ??
    (woundRow?.provider
      ? {
          name: woundRow.provider,
          ...(woundRow.location ? { place: woundRow.location } : {}),
          ...(woundRow.phone ? { phone: woundRow.phone } : {}),
        }
      : undefined);

  return {
    ...(details.woundType ? { woundType: details.woundType } : {}),
    ...(details.location ? { location: details.location } : {}),
    ...(details.hasDiabetes !== undefined ? { hasDiabetes: details.hasDiabetes } : {}),
    ...(baseline ? { baseline } : {}),
    ...(woundPhysician ? { woundPhysician } : {}),
    ...(instructionsText ? { instructionsText } : {}),
    followUps,
    ...(input.nextContact ? { nextContact: input.nextContact } : {}),
  };
}
