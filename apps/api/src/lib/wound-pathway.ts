/**
 * Loader and validator for the lower-extremity wound pathway (draft v0).
 *
 * WHY THIS SHAPE. `clinical/wound_le_pathway.v0.json` is clinical content that
 * no clinician has signed yet. It follows the same discipline as
 * `ed-universal-red-flags.ts`: the file is data, a pure validator checks it, and
 * a review gate decides whether unsigned rows may be used. The difference is
 * that this validator COLLECTS every error instead of throwing on the first
 * one, because the draft is also a document a clinician reads, and a single
 * run should list everything wrong with it.
 *
 * NO I/O except `readWoundPathwayFile`. No database, no network, no clock.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  WoundAutonomy,
  WoundCareFacts,
  WoundPathway,
  WoundRedFlag,
  WoundTeachBackItem,
  WoundTouchpointSpec,
} from './wound-pathway-types';

/**
 * Same resolution approach as `ed-universal-red-flags.ts`: four levels up from
 * `apps/api/src/lib` is the repo root. When this file is executed from `dist/`
 * the compiled layout is `dist/apps/api/src/lib`, so the same relative walk
 * lands in `dist/`; fall back to the repo-root copy in that case.
 */
const WOUND_PATHWAY_PATH = resolve(__dirname, '../../../../clinical/wound_le_pathway.v0.json');
const WOUND_PATHWAY_PATH_FROM_DIST = resolve(
  __dirname,
  '../../../../../clinical/wound_le_pathway.v0.json'
);

/** Read the pathway JSON. The only I/O in this module. */
export function readWoundPathwayFile(path?: string): unknown {
  if (path) return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  try {
    return JSON.parse(readFileSync(WOUND_PATHWAY_PATH, 'utf8')) as unknown;
  } catch {
    return JSON.parse(readFileSync(WOUND_PATHWAY_PATH_FROM_DIST, 'utf8')) as unknown;
  }
}

const DEMO_PHONE_PATTERN = /^\+1555010\d{4}$/;
const MAX_DAY = 90;

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export type WoundPathwayValidation =
  | { ok: true; pathway: WoundPathway }
  | { ok: false; errors: string[] };

/**
 * Validate the whole file and return EVERY problem found. Never throws.
 *
 * The checks are the ones the demo depends on being true: stable unique keys,
 * a review field present on every clinical row (value may be null, that is the
 * draft state), priority-1 teach-back items that can actually be asked and
 * scored, schedule days inside the 90-day course, demo phones inside the
 * fictional range, and exactly one primary measure.
 */
export function validateWoundPathway(raw: unknown): WoundPathwayValidation {
  const errors: string[] = [];

  if (!isDict(raw)) {
    return { ok: false, errors: ['pathway: file must be a JSON object'] };
  }

  const file = raw;

  if (file.key !== 'wound_le_12wk') {
    errors.push('pathway.key: must be "wound_le_12wk"');
  }
  if (!isNonEmptyString(file.version)) {
    errors.push('pathway.version: must be a non-empty string');
  }
  if (file.status !== 'draft_for_clinical_review' && file.status !== 'approved') {
    errors.push('pathway.status: must be "draft_for_clinical_review" or "approved"');
  }
  if (!isNonEmptyString(file.title)) {
    errors.push('pathway.title: must be a non-empty string');
  }

  const courseWeeks = typeof file.courseWeeks === 'number' ? file.courseWeeks : null;
  if (courseWeeks === null || !Number.isInteger(courseWeeks) || courseWeeks < 1) {
    errors.push('pathway.courseWeeks: must be a positive integer');
  }

  const arrayOf = (field: string): unknown[] => {
    const value = file[field];
    if (!Array.isArray(value)) {
      errors.push(`pathway.${field}: must be an array`);
      return [];
    }
    return value;
  };

  const redFlags = arrayOf('redFlags');
  const teachBack = arrayOf('teachBack');
  const logistics = arrayOf('logistics');
  const schedule = arrayOf('schedule');
  const destinations = arrayOf('destinations');
  const measures = arrayOf('measures');

  // --- keys unique across the five keyed collections -----------------------
  const seen = new Map<string, string>();
  const collectKeys = (rows: unknown[], collection: string): void => {
    rows.forEach((row, index) => {
      if (!isDict(row)) {
        errors.push(`${collection}[${index}]: must be an object`);
        return;
      }
      const key = row.key;
      if (!isNonEmptyString(key)) {
        errors.push(`${collection}[${index}].key: must be a non-empty string`);
        return;
      }
      const previous = seen.get(key);
      if (previous) {
        errors.push(`duplicate key "${key}": ${collection}[${index}] collides with ${previous}`);
        return;
      }
      seen.set(key, `${collection}[${index}]`);
    });
  };
  collectKeys(redFlags, 'redFlags');
  collectKeys(teachBack, 'teachBack');
  collectKeys(logistics, 'logistics');
  collectKeys(schedule, 'schedule');
  collectKeys(destinations, 'destinations');

  // --- red flags -----------------------------------------------------------
  redFlags.forEach((row, index) => {
    if (!isDict(row)) return;
    const at = `redFlags[${index}]`;
    if (row.tier !== 'emergency' && row.tier !== 'same_day') {
      errors.push(`${at}.tier: must be "emergency" or "same_day"`);
    }
    if (!isNonEmptyString(row.en)) {
      errors.push(`${at}.en: must be a non-empty string`);
    }
    if (!isNonEmptyString(row.source)) {
      errors.push(`${at}.source: must be a non-empty string`);
    }
    if (!('reviewedBy' in row)) {
      errors.push(`${at}.reviewedBy: key must be present (null means unsigned draft)`);
    }
  });

  // --- teach-back ----------------------------------------------------------
  teachBack.forEach((row, index) => {
    if (!isDict(row)) return;
    const at = `teachBack[${index}]`;
    if (!('reviewedBy' in row)) {
      errors.push(`${at}.reviewedBy: key must be present (null means unsigned draft)`);
    }
    if (row.priority !== 1 && row.priority !== 2) {
      errors.push(`${at}.priority: must be 1 or 2`);
      return;
    }
    if (row.priority !== 1) return;
    const elicit = isDict(row.elicit) ? row.elicit : null;
    if (!elicit || !isNonEmptyString(elicit.en)) {
      errors.push(`${at}.elicit.en: priority-1 items must have a non-empty English ask`);
    }
    const mustCover = isDict(row.mustCover) ? row.mustCover : null;
    const covered = mustCover && Array.isArray(mustCover.en) ? mustCover.en : [];
    if (covered.filter(isNonEmptyString).length === 0) {
      errors.push(`${at}.mustCover.en: priority-1 items must have at least one must-cover point`);
    }
  });

  // --- schedule ------------------------------------------------------------
  const SYMBOLIC_DAYS = new Set(['visit_minus_1', 'visit_day', 'visit_plus_3h', 'on_missed_visit']);
  schedule.forEach((row, index) => {
    if (!isDict(row)) return;
    const at = `schedule[${index}]`;
    const day = row.day;
    if (typeof day === 'number') {
      if (!Number.isInteger(day) || day < 0 || day > MAX_DAY) {
        errors.push(`${at}.day: numeric day ${day} must be within 0..${MAX_DAY}`);
      }
    } else if (typeof day === 'string') {
      if (!SYMBOLIC_DAYS.has(day)) {
        errors.push(`${at}.day: unknown symbolic day "${day}"`);
      }
    } else {
      errors.push(`${at}.day: must be a number or a symbolic day`);
    }

    if (row.repeatWeeks !== undefined) {
      if (!Array.isArray(row.repeatWeeks)) {
        errors.push(`${at}.repeatWeeks: must be an array of week numbers`);
      } else {
        const ceiling = courseWeeks ?? MAX_DAY;
        for (const week of row.repeatWeeks) {
          if (typeof week !== 'number' || !Number.isInteger(week) || week < 1 || week > ceiling) {
            errors.push(`${at}.repeatWeeks: week ${String(week)} is outside 1..${ceiling}`);
          }
        }
      }
    }
  });

  // --- destinations --------------------------------------------------------
  destinations.forEach((row, index) => {
    if (!isDict(row)) return;
    const at = `destinations[${index}]`;
    if (row.demo !== true) return;
    const phone = row.phone;
    if (phone === null) return;
    if (typeof phone !== 'string' || !DEMO_PHONE_PATTERN.test(phone)) {
      errors.push(
        `${at}.phone: a demo destination phone must be null or match +1555010xxxx (got ${JSON.stringify(phone)})`
      );
    }
  });

  // --- measures ------------------------------------------------------------
  let primaryCount = 0;
  measures.forEach((row, index) => {
    if (!isDict(row)) {
      errors.push(`measures[${index}]: must be an object`);
      return;
    }
    if (!isNonEmptyString(row.key)) {
      errors.push(`measures[${index}].key: must be a non-empty string`);
    }
    if (!isNonEmptyString(row.formula)) {
      errors.push(`measures[${index}].formula: must be a non-empty string`);
    }
    if (row.primary === true) primaryCount += 1;
  });
  if (primaryCount !== 1) {
    errors.push(`measures: exactly one measure must be primary (found ${primaryCount})`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, pathway: raw as unknown as WoundPathway };
}

/** Clinical rows whose `reviewedBy` is null, as "collection:key". */
function unsignedClinicalKeys(pathway: WoundPathway): string[] {
  const unsigned: string[] = [];
  for (const row of pathway.redFlags) {
    if (row.reviewedBy === null) unsigned.push(`redFlags:${row.key}`);
  }
  for (const row of pathway.teachBack) {
    if (row.reviewedBy === null) unsigned.push(`teachBack:${row.key}`);
  }
  return unsigned;
}

/**
 * THE REVIEW GATE. Validation errors throw with every error listed. Unsigned
 * clinical rows throw unless the caller says `allowUnreviewed: true`, in which
 * case the returned pathway is stamped `draft: true` so every rendered surface
 * can say it is not clinically approved.
 */
export function loadWoundPathway(opts: { allowUnreviewed: boolean; path?: string }): WoundPathway {
  const result = validateWoundPathway(readWoundPathwayFile(opts.path));
  if (!result.ok) {
    throw new Error(`wound_le_pathway is invalid:\n${result.errors.join('\n')}`);
  }

  const unsigned = unsignedClinicalKeys(result.pathway);
  if (unsigned.length > 0 && !opts.allowUnreviewed) {
    throw new Error(
      `wound_le_pathway has ${unsigned.length} clinical row(s) no clinician has signed: ${unsigned.join(', ')}`
    );
  }

  if (unsigned.length === 0) return result.pathway;
  return { ...result.pathway, draft: true };
}

export interface ExpandedWoundTouchpoint extends WoundTouchpointSpec {
  /** `key`, or `key_w{n}` for a weekly expansion. */
  expandedKey: string;
  /** null for symbolic days resolved against a booked visit. */
  dayNumber: number | null;
}

/**
 * Expand the weekly call template into one touchpoint per week, in place.
 *
 * Deterministic: schedule order is preserved, and each template's weekly
 * expansions sit where the template sat, in ascending week order.
 */
export function expandSchedule(pathway: WoundPathway): ExpandedWoundTouchpoint[] {
  const expanded: ExpandedWoundTouchpoint[] = [];
  for (const spec of pathway.schedule) {
    if (spec.repeatWeeks && spec.repeatWeeks.length > 0) {
      const weeks = [...spec.repeatWeeks].sort((a, b) => a - b);
      for (const week of weeks) {
        expanded.push({ ...spec, expandedKey: `${spec.key}_w${week}`, dayNumber: 7 * week });
      }
      continue;
    }
    expanded.push({
      ...spec,
      expandedKey: spec.key,
      dayNumber: typeof spec.day === 'number' ? spec.day : null,
    });
  }
  return expanded;
}

const AUTONOMY_WORDS: Record<WoundAutonomy, string> = {
  alone: 'you may do this alone',
  propose_one_tap: 'propose it; the care manager approves in one tap',
  never: 'never',
};

function redFlagLine(flag: WoundRedFlag): string {
  const phrases = flag.patientPhrases.length > 0 ? ` She may say: "${flag.patientPhrases.join('"; "')}".` : '';
  return `- ${flag.key}: ${flag.en}.${phrases} Action: ${flag.action}`;
}

export function teachBackLine(item: WoundTeachBackItem): string {
  const applies = item.appliesTo ? ` [${item.appliesTo.replace(/_/g, ' ')}]` : '';
  const cover = item.mustCover.en.join('; ');
  return `- ${item.key} (priority ${item.priority})${applies}: ask "${item.elicit.en}" — must cover: ${cover}`;
}

/**
 * The compact block Heather's prompt includes. Deterministic, English only,
 * and kept under 9,000 characters so it can sit inside an opening prompt
 * without pushing latency up.
 */
export function buildWoundCarePlanPromptBlock(pathway: WoundPathway, lang: 'en'): string {
  if (lang !== 'en') {
    throw new Error(`buildWoundCarePlanPromptBlock: only "en" is reviewed (got "${lang}")`);
  }

  const emergency = pathway.redFlags.filter((flag) => flag.tier === 'emergency');
  const sameDay = pathway.redFlags.filter((flag) => flag.tier === 'same_day');

  const sections: string[] = [];

  sections.push(
    `WOUND CARE PLAN (${pathway.key} ${pathway.version}) — DRAFT v0 for Dr. Prasad's review. Not clinically approved.`
  );

  sections.push(
    ['CALL 911 NOW IF ANY OF THESE (emergency):', ...emergency.map(redFlagLine)].join('\n')
  );

  sections.push(
    ['THE CARE MANAGER HEARS ABOUT THESE TODAY (same day):', ...sameDay.map(redFlagLine)].join('\n')
  );

  sections.push(
    [
      'LOGISTICS, AND HOW MUCH YOU MAY DO:',
      ...pathway.logistics.map(
        (rule) =>
          `- ${rule.key}: ${rule.en} — ${AUTONOMY_WORDS[rule.autonomy]}. Verify: ${rule.verification}.`
      ),
    ].join('\n')
  );

  sections.push(['YOU NEVER:', ...pathway.never.map((line) => `- ${line}`)].join('\n'));

  sections.push(
    [
      'TEACH-BACK (ask, then listen for the must-cover points):',
      ...pathway.teachBack.map(teachBackLine),
    ].join('\n')
  );

  return sections.join('\n\n');
}

// ---------------------------------------------------------------------------
// ED wound care call (FEATURE_WOUND_CARE_PROTOCOL, 2026-09-27)
//
// buildWoundCarePlanPromptBlock above is the DEMO block and stays byte-identical
// (the demo pack depends on it). The call-time block below is site-neutral: it
// renders each red flag's criterion and patient phrases but never its `action`
// text, which names Methodist South, because the ED lane may run at any site.
// ---------------------------------------------------------------------------

/** A red flag as the live call may say it: criterion and phrases, no site action. */
export function redFlagLineForCall(flag: WoundRedFlag): string {
  const phrases =
    flag.patientPhrases.length > 0 ? ` They may say: "${flag.patientPhrases.join('"; "')}".` : '';
  return `- ${flag.key}: ${flag.en}.${phrases}`;
}

const FOOT_LOCATION = /\b(foot|feet|heel|toe|toes|sole)\b/i;

/**
 * The teach-back rows that apply to THIS patient, by `appliesTo`:
 *   foot_wound_only  diabetic foot ulcer, pressure injury, or a location naming
 *                    the foot, heel, toe or sole
 *   venous_only      venous leg ulcer
 *   diabetic_only    diabetes = yes
 * An unknown or `other` wound type drops both offloading and compression (the
 * block then says so); a venous leg ulcer patient is never taught to keep
 * weight off the foot.
 */
export function selectWoundTeachBackItems(
  pathway: WoundPathway,
  facts: Pick<WoundCareFacts, 'woundType' | 'location' | 'hasDiabetes'>
): WoundTeachBackItem[] {
  const known = facts.woundType !== undefined && facts.woundType !== 'other';
  const footWound =
    known &&
    (facts.woundType === 'diabetic_foot_ulcer' ||
      facts.woundType === 'pressure_injury' ||
      FOOT_LOCATION.test(facts.location ?? ''));
  const venous = facts.woundType === 'venous_leg_ulcer';
  return pathway.teachBack.filter((item) => {
    switch (item.appliesTo) {
      case 'foot_wound_only':
        return footWound;
      case 'venous_only':
        return venous;
      case 'diabetic_only':
        return facts.hasDiabetes === true;
      default:
        return true;
    }
  });
}

/** The wound care plan as the live ED wound care call reads it. English only. */
export function buildWoundCarePlanBlockForCall(
  pathway: WoundPathway,
  facts: Pick<WoundCareFacts, 'woundType' | 'location' | 'hasDiabetes'>
): string {
  const emergency = pathway.redFlags.filter((flag) => flag.tier === 'emergency');
  const sameDay = pathway.redFlags.filter((flag) => flag.tier === 'same_day');
  const draft = pathway.draft ? ' DRAFT: demo org only, not clinically approved' : '';
  const teachBack = selectWoundTeachBackItems(pathway, facts).map((item) =>
    item.priority === 2 ? `${teachBackLine(item)} (only if the call is going well on time)` : teachBackLine(item)
  );
  if (facts.woundType === undefined || facts.woundType === 'other') {
    teachBack.push(
      '- Wound type not documented: do not teach offloading or compression; note it for the care team.'
    );
  }

  return [
    `=== WOUND CARE PLAN (${pathway.key} ${pathway.version})${draft} ===`,
    'CALL 911 NOW (tell them first, then create_escalation level="emergency", promptType="wound-red-flag"):',
    ...emergency.map(redFlagLineForCall),
    'THESE ARE ANSWERED BY THE WOUND CHECK (record_wound_check decides; do not page for them yourself):',
    ...sameDay.map(redFlagLineForCall),
    'YOU NEVER:',
    ...pathway.never.map((line) => `- ${line}`),
    'TEACH-BACK ITEMS FOR THIS PATIENT (ask, then listen for the must-cover points):',
    ...teachBack,
    'The care plan rows describe one example patient as "she". Speak to this patient directly as "you".',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// The Markdown document Royi sends Dr. Prasad
// ---------------------------------------------------------------------------

/** The exact words on every rendered surface while the pathway is unsigned. */
export const WOUND_PATHWAY_DRAFT_BANNER =
  "Draft v0 for Dr. Prasad's review. Not clinically approved.";

/**
 * The open questions the pathway cannot answer for itself. They are part of the
 * document, not the clinical content, which is why they live here rather than
 * in the JSON.
 */
export const WOUND_PATHWAY_OPEN_QUESTIONS: readonly string[] = [
  'Cohort and units at South: which floors and which discharges are in scope?',
  'All payers, or TennCare only, and how is TennCare reported separately?',
  'Is this quality improvement, or does it need IRB review?',
  'Who signs the pathway as clinical champion?',
  'Who is the named South care manager for same-day escalations?',
  'How may Heather book at the South Wound Healing Center: call the scheduler, or a direct scheduling path?',
  "May MLH request TennCare rides on the patient's behalf, and what is each plan's ride line?",
  'Which supplier fills dressing orders?',
  'What is the daily roster feed: an Epic report delivered as a secure CSV?',
  'What is the attendance feed: the wound-center schedule?',
  'How do contact notes reach Epic (copy and paste at first)?',
];

/** Escape the characters that would break a GitHub-flavored Markdown cell. */
function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function mdTable(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(' | ')} |`;
  const rule = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((cells) => `| ${cells.map(mdCell).join(' | ')} |`).join('\n');
  return rows.length > 0 ? `${head}\n${rule}\n${body}` : `${head}\n${rule}`;
}

function mdBullets(items: readonly string[]): string {
  if (items.length === 0) return '_None recorded._';
  return items.map((item) => `- ${item}`).join('\n');
}

/**
 * A readable clinical draft, not code output: the same sections as the HTML
 * page, in Markdown, ending with the questions only Dr. Prasad and Krystal can
 * answer. Deterministic — the same pathway always produces the same bytes.
 */
export function renderWoundPathwayMarkdown(pathway: WoundPathway): string {
  const emergency = pathway.redFlags.filter((flag) => flag.tier === 'emergency');
  const sameDay = pathway.redFlags.filter((flag) => flag.tier === 'same_day');
  const schedule = expandSchedule(pathway);

  const out: string[] = [];

  out.push(`# ${pathway.title}`);
  out.push(`> **${WOUND_PATHWAY_DRAFT_BANNER}**`);
  out.push(
    `\`${pathway.key}\` · version \`${pathway.version}\` · status \`${pathway.status}\` · drafted by ${pathway.owner.draftedBy} on ${pathway.owner.draftedAt} · clinical approver: ${pathway.owner.clinicalApprover ?? 'not recorded'}.`
  );
  out.push(
    `Every clinical row in this draft carries \`reviewedBy: null\`. Nothing here reaches a patient until a clinician signs it.`
  );

  out.push('## Who is in the cohort');
  out.push('**Include**');
  out.push(mdBullets(pathway.cohort.include));
  out.push('**Exclude**');
  out.push(mdBullets(pathway.cohort.exclude));
  out.push(`**Payers.** ${pathway.cohort.payers}`);

  out.push(`## The ${pathway.courseWeeks}-week schedule`);
  out.push(
    `First visit target: within ${pathway.firstVisitTargetDays} days of discharge. Symbolic days resolve against the booked visit.`
  );
  out.push(
    mdTable(
      ['Touchpoint', 'Channel', 'Day', 'Identity check', 'Purpose'],
      schedule.map((touchpoint) => [
        `\`${touchpoint.expandedKey}\``,
        touchpoint.channel,
        touchpoint.dayNumber === null
          ? String(touchpoint.day).replace(/_/g, ' ')
          : `Day ${touchpoint.dayNumber}`,
        touchpoint.identityGate ? 'Yes' : 'No',
        touchpoint.purpose,
      ])
    )
  );

  out.push('## When Heather escalates');
  out.push('### Emergency: tell her to call 911 now');
  out.push(
    mdTable(
      ['Key', 'What she screens for', 'How patients say it', 'Action', 'Source'],
      redFlagMarkdownRows(emergency)
    )
  );
  out.push('### Same day: the South care manager hears about it today');
  out.push(
    mdTable(
      ['Key', 'What she screens for', 'How patients say it', 'Action', 'Source'],
      redFlagMarkdownRows(sameDay)
    )
  );

  out.push('## Teach-back');
  out.push(
    mdTable(
      ['Key', 'Priority', 'Applies to', 'Ask', 'Must cover', 'Content comes from'],
      pathway.teachBack.map((item) => [
        `\`${item.key}\``,
        String(item.priority),
        item.appliesTo ? item.appliesTo.replace(/_/g, ' ') : 'everyone',
        item.elicit.en,
        item.mustCover.en.join('; '),
        item.contentSource === 'wound_center_written_instructions'
          ? "the wound center's written instructions"
          : 'this pathway',
      ])
    )
  );

  out.push('## Logistics, and how much Heather may do');
  out.push(
    mdTable(
      ['Key', 'Trigger', 'Autonomy', 'Verification', 'Care manager sees'],
      pathway.logistics.map((rule) => [
        `\`${rule.key}\``,
        rule.en,
        AUTONOMY_WORDS[rule.autonomy],
        rule.verification,
        rule.careManagerVisibility.replace(/_/g, ' '),
      ])
    )
  );

  out.push('## What Heather never does');
  out.push(mdBullets(pathway.never));

  out.push('## Transport');
  out.push(
    `Rides are booked at least ${pathway.transport.minLeadBusinessDays} business days ahead. ${pathway.transport.source}`
  );
  out.push(
    mdTable(
      ['Plan', 'Ride line'],
      pathway.transport.rideLinesByPlan.map((line) => [line.plan, line.label])
    )
  );

  out.push('## Supplies');
  out.push(mdBullets(pathway.supplies.checklist));
  out.push(`**Verification.** ${pathway.supplies.verification}`);

  out.push('## Missed visits');
  out.push('**The same day**');
  out.push(mdBullets(pathway.missedVisit.sameDay));
  out.push('**Hand off when**');
  out.push(mdBullets(pathway.missedVisit.handoffWhen));

  out.push('## Measures');
  out.push(
    mdTable(
      ['Measure', 'Key', 'Formula'],
      pathway.measures.map((measure) => [
        measure.primary ? `${measure.label} (primary)` : measure.label,
        `\`${measure.key}\``,
        measure.formula,
      ])
    )
  );

  out.push('## Where patients go');
  out.push(
    mdTable(
      ['Destination', 'Kind', 'Network', 'Capabilities', 'Scheduling', 'Phone'],
      pathway.destinations.map((destination) => [
        destination.label,
        destination.kind.replace(/_/g, ' '),
        destination.networkStatus.replace(/_/g, ' '),
        destination.capabilities.join(', ') || 'not recorded',
        destination.schedulingMode.replace(/_/g, ' '),
        destination.phone ?? 'not recorded',
      ])
    )
  );
  out.push(
    'Demo destinations. The phone numbers above are fictional numbers reserved for documentation, not working lines.'
  );

  out.push('## Sources');
  out.push(mdBullets(pathway.sources));

  out.push('## Questions for Dr. Prasad and Krystal');
  out.push(mdBullets(WOUND_PATHWAY_OPEN_QUESTIONS));

  out.push(`_${WOUND_PATHWAY_DRAFT_BANNER}_`);

  return `${out.join('\n\n')}\n`;
}

function redFlagMarkdownRows(flags: WoundRedFlag[]): string[][] {
  return flags.map((flag) => [
    `\`${flag.key}\``,
    flag.en,
    flag.patientPhrases.map((phrase) => `"${phrase}"`).join('; '),
    flag.action,
    flag.source,
  ]);
}
