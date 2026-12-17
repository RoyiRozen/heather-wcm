/**
 * The draft wound care plan as ONE self-contained HTML page.
 *
 * WHY SELF-CONTAINED. This page is opened from a laptop in a conference room,
 * and forwarded to a clinician afterwards. It therefore loads nothing: no web
 * font, no CDN, no image, no script. The brand look comes from the system font
 * stack and inline CSS only. A test asserts the output contains no `http://`,
 * `https://`, `<script` or `src=`.
 *
 * WHY THE BANNER. Every clinical row in `clinical/wound_le_pathway.v0.json`
 * ships `reviewedBy: null`, so the page says so at the top, in the exact words
 * the plan fixes.
 */
import type {
  WoundDestination,
  WoundLogisticsRule,
  WoundPathway,
  WoundRedFlag,
  WoundTeachBackItem,
} from '../lib/wound-pathway-types';
import { expandSchedule } from '../lib/wound-pathway';

/** The exact words on every rendered surface while the pathway is unsigned. */
export const WOUND_DRAFT_BANNER = "Draft v0 for Dr. Prasad's review. Not clinically approved.";

/**
 * Local copy of the receipt renderer's escaping. `episode-receipt.ts` keeps its
 * `escapeHtml` private (only `redactReceiptPhi` is exported), so the rule is
 * duplicated rather than the export widened: this page renders no patient text,
 * so nothing here should ever need the PHI redactor.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const FONT_STACK = 'Poppins, Arial, Helvetica, sans-serif';
const PAGE_WASH = 'linear-gradient(135deg,#ffffff 0%,#AFCFF1 55%,#FDB6AA 100%)';
const INK = '#2B2A29';
const MUTED = '#7A7370';
const RULE = '#E6E1DC';
const SKY_DEEP = '#4E7BA6';

/** High / Watch / Stable, deepened so the text carries on a pale fill. */
const PILLS = {
  emergency: { fg: '#D2553F', bg: '#FBE7E0', label: 'Call 911 now' },
  same_day: { fg: '#B57A43', bg: '#F8EADB', label: 'Care manager today' },
  heather: { fg: '#4E8C73', bg: '#E5F0EA', label: 'Heather handles it' },
} as const;

function pill(kind: keyof typeof PILLS, text?: string): string {
  const spec = PILLS[kind];
  return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${spec.bg};color:${spec.fg};font-size:11.5px;font-weight:600;letter-spacing:.02em">${escapeHtml(text ?? spec.label)}</span>`;
}

function sectionTitle(text: string): string {
  return `<h2 style="margin:28px 0 10px;font-size:17px;font-weight:600;color:${INK}">${escapeHtml(text)}</h2>`;
}

function eyebrow(text: string): string {
  return `<div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:${MUTED};font-weight:600;margin-top:18px">${escapeHtml(text)}</div>`;
}

function table(headers: string[], rows: string[][]): string {
  const head = headers
    .map(
      (header) =>
        `<th style="text-align:left;padding:8px 10px;border-bottom:1px solid ${RULE};font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:${MUTED};font-weight:600">${escapeHtml(header)}</th>`
    )
    .join('');
  const body = rows
    .map(
      (cells) =>
        `<tr>${cells
          .map(
            (cell) =>
              `<td style="padding:9px 10px;border-bottom:1px solid ${RULE};font-size:13px;line-height:1.55;vertical-align:top">${cell}</td>`
          )
          .join('')}</tr>`
    )
    .join('');
  return `<table style="width:100%;border-collapse:collapse;margin-top:8px"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function bulletList(items: string[]): string {
  if (items.length === 0) {
    return `<p style="margin:6px 0 0;color:${MUTED};font-size:13px">None recorded</p>`;
  }
  return `<ul style="margin:6px 0 0;padding-left:20px;font-size:13px;line-height:1.6">${items
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('')}</ul>`;
}

function redFlagRows(flags: WoundRedFlag[]): string[][] {
  return flags.map((flag) => [
    `<strong>${escapeHtml(flag.key)}</strong>`,
    escapeHtml(flag.en),
    flag.patientPhrases.map((phrase) => `&ldquo;${escapeHtml(phrase)}&rdquo;`).join('<br>'),
    escapeHtml(flag.action),
    `<span style="color:${MUTED};font-size:12px">${escapeHtml(flag.source)}</span>`,
  ]);
}

const AUTONOMY_LABEL: Record<WoundLogisticsRule['autonomy'], string> = {
  alone: 'Alone',
  propose_one_tap: 'Proposes, one tap',
  never: 'Never',
};

function autonomyPill(rule: WoundLogisticsRule): string {
  if (rule.autonomy === 'alone') return pill('heather', AUTONOMY_LABEL.alone);
  if (rule.autonomy === 'propose_one_tap') return pill('same_day', AUTONOMY_LABEL.propose_one_tap);
  return pill('emergency', AUTONOMY_LABEL.never);
}

function teachBackRows(items: WoundTeachBackItem[]): string[][] {
  return items.map((item) => [
    `<strong>${escapeHtml(item.key)}</strong>`,
    String(item.priority),
    escapeHtml(item.elicit.en),
    item.mustCover.en.map((point) => escapeHtml(point)).join('<br>'),
    escapeHtml(
      item.contentSource === 'wound_center_written_instructions'
        ? "Wound center's written instructions"
        : 'This pathway'
    ),
  ]);
}

function destinationRows(destinations: WoundDestination[]): string[][] {
  return destinations.map((destination) => [
    `<strong>${escapeHtml(destination.label)}</strong>`,
    escapeHtml(destination.kind.replace(/_/g, ' ')),
    escapeHtml(destination.networkStatus.replace(/_/g, ' ')),
    escapeHtml(destination.capabilities.join(', ') || 'not recorded'),
    escapeHtml(destination.phone ?? 'Not recorded'),
  ]);
}

/** Render the whole pathway as one page. Pure, deterministic, no I/O. */
export function renderWoundCarePlanHtml(pathway: WoundPathway): string {
  const emergency = pathway.redFlags.filter((flag) => flag.tier === 'emergency');
  const sameDay = pathway.redFlags.filter((flag) => flag.tier === 'same_day');
  const schedule = expandSchedule(pathway);

  const scheduleRows = schedule.map((touchpoint) => [
    `<strong>${escapeHtml(touchpoint.expandedKey)}</strong>`,
    escapeHtml(touchpoint.channel),
    escapeHtml(
      touchpoint.dayNumber === null ? String(touchpoint.day).replace(/_/g, ' ') : `Day ${touchpoint.dayNumber}`
    ),
    escapeHtml(touchpoint.identityGate ? 'Yes' : 'No'),
    escapeHtml(touchpoint.purpose),
  ]);

  const logisticsRows = pathway.logistics.map((rule) => [
    `<strong>${escapeHtml(rule.key)}</strong>`,
    escapeHtml(rule.en),
    autonomyPill(rule),
    escapeHtml(rule.verification),
    escapeHtml(rule.careManagerVisibility.replace(/_/g, ' ')),
  ]);

  const measureRows = pathway.measures.map((measure) => [
    `<strong>${escapeHtml(measure.label)}</strong>${measure.primary ? ` ${pill('heather', 'Primary')}` : ''}`,
    `<span style="color:${MUTED};font-size:12px">${escapeHtml(measure.key)}</span>`,
    escapeHtml(measure.formula),
  ]);

  const rideRows = pathway.transport.rideLinesByPlan.map((line) => [
    escapeHtml(line.plan),
    escapeHtml(line.label),
  ]);

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(pathway.title)}</title></head><body style="margin:0;padding:24px;background:${PAGE_WASH};font-family:${FONT_STACK};color:${INK}">
<div style="max-width:880px;margin:0 auto;background:#fff;border-radius:20px;padding:30px;box-shadow:0 8px 30px rgba(0,0,0,.06)">

  <div style="padding:14px 16px;border-radius:14px;background:${PILLS.emergency.bg};color:${PILLS.emergency.fg};font-size:14px;font-weight:600">${escapeHtml(WOUND_DRAFT_BANNER)}</div>

  <div style="margin-top:18px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:${PILLS.emergency.fg};font-weight:600">MedComm &middot; Clinician Dashboard &middot; wound pathway</div>
  <h1 style="margin:6px 0 2px;font-size:25px;font-weight:600">${escapeHtml(pathway.title)}</h1>
  <p style="margin:0;color:${MUTED};font-size:13.5px">${escapeHtml(pathway.key)} &middot; ${escapeHtml(pathway.version)} &middot; ${escapeHtml(pathway.status.replace(/_/g, ' '))} &middot; drafted by ${escapeHtml(pathway.owner.draftedBy)} on ${escapeHtml(pathway.owner.draftedAt)} &middot; clinical approver ${escapeHtml(pathway.owner.clinicalApprover ?? 'not recorded')}</p>

  ${sectionTitle('Who is in the cohort')}
  ${eyebrow('Include')}
  ${bulletList(pathway.cohort.include)}
  ${eyebrow('Exclude')}
  ${bulletList(pathway.cohort.exclude)}
  ${eyebrow('Payers')}
  <p style="margin:6px 0 0;font-size:13px;line-height:1.6">${escapeHtml(pathway.cohort.payers)}</p>

  ${sectionTitle(`The ${pathway.courseWeeks}-week schedule`)}
  <p style="margin:0;color:${MUTED};font-size:13px">First visit target: within ${escapeHtml(String(pathway.firstVisitTargetDays))} days of discharge. Symbolic days resolve against the booked visit.</p>
  ${table(['Touchpoint', 'Channel', 'Day', 'Identity check', 'Purpose'], scheduleRows)}

  ${sectionTitle('When Heather escalates')}
  ${eyebrow('Emergency')}
  <p style="margin:6px 0 0">${pill('emergency')}</p>
  ${table(['Key', 'What she screens for', 'How patients say it', 'Action', 'Source'], redFlagRows(emergency))}
  ${eyebrow('Same day')}
  <p style="margin:6px 0 0">${pill('same_day')}</p>
  ${table(['Key', 'What she screens for', 'How patients say it', 'Action', 'Source'], redFlagRows(sameDay))}

  ${sectionTitle('Teach-back')}
  ${table(['Key', 'Priority', 'Ask', 'Must cover', 'Content comes from'], teachBackRows(pathway.teachBack))}

  ${sectionTitle('Logistics, and how much Heather may do')}
  ${table(['Key', 'Trigger', 'Autonomy', 'Verification', 'Care manager sees'], logisticsRows)}

  ${sectionTitle('What Heather never does')}
  ${bulletList(pathway.never)}

  ${sectionTitle('Transport')}
  <p style="margin:6px 0 0;font-size:13px;line-height:1.6">Rides are booked at least ${escapeHtml(String(pathway.transport.minLeadBusinessDays))} business days ahead. ${escapeHtml(pathway.transport.source)}</p>
  ${table(['Plan', 'Ride line'], rideRows)}

  ${sectionTitle('Supplies')}
  ${bulletList(pathway.supplies.checklist)}
  <p style="margin:8px 0 0;font-size:13px;color:${MUTED}">Verification: ${escapeHtml(pathway.supplies.verification)}</p>

  ${sectionTitle('Missed visits')}
  ${eyebrow('Same day')}
  ${bulletList(pathway.missedVisit.sameDay)}
  ${eyebrow('Hand off when')}
  ${bulletList(pathway.missedVisit.handoffWhen)}

  ${sectionTitle('Measures')}
  ${table(['Measure', 'Key', 'Formula'], measureRows)}

  ${sectionTitle('Where patients go')}
  ${table(['Destination', 'Kind', 'Network', 'Capabilities', 'Phone'], destinationRows(pathway.destinations))}
  <p style="margin:8px 0 0;font-size:12px;color:${MUTED}">Demo destinations. Phone numbers are fictional and reserved for documentation.</p>

  ${sectionTitle('Sources')}
  ${bulletList(pathway.sources)}

  <div style="margin-top:26px;padding-top:14px;border-top:1px solid ${RULE};font-size:12px;color:${SKY_DEEP}">${escapeHtml(WOUND_DRAFT_BANNER)}</div>
</div></body></html>`;
}
