/**
 * The offline demo pack: index and measures pages.
 *
 * Pure. Same inputs in, same bytes out. Nothing here reads the clock, the
 * network or a database, so `npm run demo:wound-pack` twice in a row produces
 * byte-identical HTML (the manifest is the only file carrying a build time,
 * and it is JSON, not a page).
 *
 * The pack is what runs in the room with the Wi-Fi off: every page is
 * self-contained, every link is relative, and no page loads a script or an
 * off-machine asset.
 */
import type {
  WoundCourseMetrics,
  WoundPathway,
} from '../lib/wound-pathway-types';
import { WOUND_MEASURE_FORMULAS } from '../lib/wound-course-metrics';

export const WOUND_DRAFT_BANNER =
  "Draft v0 for Dr. Prasad's review. Not clinically approved.";

export const WOUND_SYNTHETIC_LINE =
  'Everything here is synthetic. The care plan is a draft for Dr. Prasad’s review.';

const FONT_STACK = 'Poppins, Arial, Helvetica, sans-serif';
const PAGE_WASH = 'linear-gradient(135deg,#ffffff 0%,#AFCFF1 55%,#FDB6AA 100%)';
const INK = '#2B2A29';
const MUTED = '#7A7370';
const RULE = '#E6E1DC';
const SKY_DEEP = '#4E7BA6';
const CORAL_DEEP = '#D2553F';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function banner(text: string): string {
  return `<p style="margin:0 0 18px;padding:10px 14px;border-radius:10px;background:#FBE7E0;color:${CORAL_DEEP};font-size:13px;font-weight:600">${escapeHtml(
    text
  )}</p>`;
}

/** One tile on the index, in presenting order. */
export interface WoundPackTile {
  order: number;
  title: string;
  blurb: string;
  href: string;
}

/**
 * The five tiles, in the order they are presented in the room. The order is
 * the demo script, so it is data here rather than prose in the renderer.
 */
export function woundPackTiles(episodePages: {
  rides: string;
  compression: string;
  surgical: string;
}): WoundPackTile[] {
  return [
    {
      order: 1,
      title: 'Care plan',
      blurb:
        'The draft twelve-week plan: the two tiers of warning signs, and what Heather does alone, proposes for one-tap approval, or never does.',
      href: 'care-plan.html',
    },
    {
      order: 2,
      title: 'One patient, 90 days',
      blurb:
        'A diabetic foot ulcer on TennCare who needs rides. Twelve weeks, day by day, from the bedside to the last kept visit.',
      href: episodePages.rides,
    },
    {
      order: 3,
      title: 'A same-day warning sign',
      blurb:
        'A venous ulcer on Medicare with compression. What happens the day something looks wrong, and how fast a person hears about it.',
      href: episodePages.compression,
    },
    {
      order: 4,
      title: 'When Heather can’t close it',
      blurb:
        'A surgical wound on commercial coverage that heals early. What she closed alone, and what she handed to a person, with the reason.',
      href: episodePages.surgical,
    },
    {
      order: 5,
      title: 'Conversations and scores',
      blurb:
        'Six recorded conversations, replayed offline and scored against a gold standard. Five pass. One does not, and it is kept.',
      href: 'conversations.html',
    },
  ];
}

function tileHtml(tile: WoundPackTile): string {
  return `<a href="${escapeHtml(
    tile.href
  )}" style="display:block;text-decoration:none;margin:0 0 14px;padding:20px 22px;border:1px solid ${RULE};border-radius:14px;background:#ffffffee">
  <div style="font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${SKY_DEEP}">${
    tile.order
  }</div>
  <div style="margin:6px 0 4px;font-size:20px;font-weight:600;color:${INK}">${escapeHtml(
    tile.title
  )}</div>
  <div style="font-size:14px;line-height:1.5;color:${MUTED}">${escapeHtml(
    tile.blurb
  )}</div>
</a>`;
}

/**
 * `index.html`. Carries the draft banner and the synthetic line, five tiles in
 * presenting order, and a quiet link to the measures page.
 */
export function renderWoundPackIndexHtml(tiles: WoundPackTile[]): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wound care follow-up at Methodist South: live demo</title></head>
<body style="margin:0;padding:32px 24px;background:${PAGE_WASH};background-attachment:fixed;font-family:${FONT_STACK};color:${INK}">
<main style="max-width:780px;margin:0 auto">
<h1 style="margin:0 0 14px;font-size:30px;font-weight:600;line-height:1.2">Wound care follow-up at Methodist South: live demo</h1>
${banner(WOUND_DRAFT_BANNER)}
<p style="margin:0 0 26px;font-size:14px;line-height:1.6;color:${MUTED}">${escapeHtml(
    WOUND_SYNTHETIC_LINE
  )}</p>
${tiles.map(tileHtml).join('\n')}
<p style="margin:26px 0 0;font-size:13px;color:${MUTED}"><a href="measures.html" style="color:${SKY_DEEP}">How we would measure the pilot</a></p>
</main>
</body>
</html>
`;
}

/** One archetype's column on the measures table. */
export interface WoundMeasureColumn {
  key: string;
  label: string;
  metrics: WoundCourseMetrics;
}

function pct(numerator: number, denominator: number): string {
  if (denominator === 0) return '—';
  return `${Math.round((numerator / denominator) * 100)}%`;
}

/**
 * The rows of the archetype table. Each value is read straight off the
 * computed metrics; nothing is recounted here, so the page cannot drift from
 * the simulation.
 */
function measureRows(
  columns: WoundMeasureColumn[]
): Array<{ label: string; values: string[] }> {
  return [
    {
      label: 'First visit kept within 14 days',
      values: columns.map((column) =>
        column.metrics.firstVisitWithin14Days ? 'yes' : 'no'
      ),
    },
    {
      label: 'First visit day',
      values: columns.map((column) => String(column.metrics.firstVisitDay ?? '—')),
    },
    {
      label: 'Visits kept / planned',
      values: columns.map(
        (column) => `${column.metrics.visitsKept} / ${column.metrics.visitsPlanned}`
      ),
    },
    {
      label: 'Visits missed / recovered within 7 days',
      values: columns.map(
        (column) =>
          `${column.metrics.visitsMissed} / ${column.metrics.missedRecoveredWithin7Days}`
      ),
    },
    {
      label: 'Longest gap between attended visits',
      values: columns.map((column) =>
        column.metrics.longestGapDays === null
          ? '—'
          : `${column.metrics.longestGapDays} days`
      ),
    },
    {
      label: 'Weekly cadence held',
      values: columns.map((column) => (column.metrics.weeklyCadenceHeld ? 'yes' : 'no')),
    },
    {
      label: 'Same-day escalations acknowledged the same day',
      values: columns.map(
        (column) =>
          `${column.metrics.sameDayEscalationsReachedCareManagerSameDay} of ${
            column.metrics.sameDayEscalations
          } (${pct(
            column.metrics.sameDayEscalationsReachedCareManagerSameDay,
            column.metrics.sameDayEscalations
          )})`
      ),
    },
    {
      label: 'Closed by Heather / handed off / still open',
      values: columns.map(
        (column) =>
          `${column.metrics.closedByHeather} / ${column.metrics.handedOff} / ${column.metrics.stillOpen}`
      ),
    },
    {
      label: 'Supply gaps closed',
      values: columns.map((column) => String(column.metrics.suppliesGapsClosed)),
    },
    {
      label: 'Rides booked',
      values: columns.map((column) => String(column.metrics.ridesBooked)),
    },
  ];
}

/**
 * `measures.html`. Carries the synthetic line rather than the draft banner:
 * the measures are ours, not Dr. Prasad's draft clinical content.
 */
export function renderWoundMeasuresHtml(
  pathway: WoundPathway,
  columns: WoundMeasureColumn[]
): string {
  const measures = (pathway.measures ?? [])
    .map((measure) => {
      const formula = WOUND_MEASURE_FORMULAS[measure.key];
      return `<div style="margin:0 0 14px;padding:14px 16px;border:1px solid ${RULE};border-radius:12px;background:#ffffffee">
  <div style="font-size:15px;font-weight:600;color:${INK}">${escapeHtml(measure.label)}</div>
  <div style="margin-top:5px;font-size:13px;line-height:1.55;color:${MUTED}">${escapeHtml(
        formula ?? 'Formula not recorded in this draft.'
      )}</div>
</div>`;
    })
    .join('\n');

  const rows = measureRows(columns)
    .map(
      (row) =>
        `<tr><td style="padding:8px 10px;border-top:1px solid ${RULE};font-size:13px;color:${INK}">${escapeHtml(
          row.label
        )}</td>${row.values
          .map(
            (value) =>
              `<td style="padding:8px 10px;border-top:1px solid ${RULE};font-size:13px;color:${MUTED};text-align:right">${escapeHtml(
                value
              )}</td>`
          )
          .join('')}</tr>`
    )
    .join('\n');

  const head = columns
    .map(
      (column) =>
        `<th style="padding:8px 10px;font-size:12px;font-weight:600;color:${SKY_DEEP};text-align:right">${escapeHtml(
          column.label
        )}</th>`
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>How we would measure the pilot</title></head>
<body style="margin:0;padding:32px 24px;background:${PAGE_WASH};background-attachment:fixed;font-family:${FONT_STACK};color:${INK}">
<main style="max-width:900px;margin:0 auto">
<h1 style="margin:0 0 12px;font-size:26px;font-weight:600">How we would measure the pilot</h1>
<p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:${MUTED}">${escapeHtml(
    WOUND_SYNTHETIC_LINE
  )}</p>
${measures}
<h2 style="margin:28px 0 10px;font-size:17px;font-weight:600">The three synthetic patients</h2>
<table style="width:100%;border-collapse:collapse;background:#ffffffee;border:1px solid ${RULE};border-radius:12px">
<thead><tr><th style="padding:8px 10px;font-size:12px;font-weight:600;color:${SKY_DEEP};text-align:left">Measure</th>${head}</tr></thead>
<tbody>
${rows}
</tbody>
</table>
<p style="margin:22px 0 0;font-size:13px;line-height:1.6;color:${MUTED}">On 40 patients, these are computed from your roster and the wound center’s schedule. We would replace every benchmark with MLH’s own data.</p>
<p style="margin:20px 0 0;font-size:13px"><a href="index.html" style="color:${SKY_DEEP}">Back to index</a></p>
</main>
</body>
</html>
`;
}
