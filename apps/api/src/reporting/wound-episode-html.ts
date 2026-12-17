/**
 * The 90-day wound episode, rendered as ONE self-contained HTML page.
 *
 * Self-contained means exactly that: inline CSS, no `<script>`, no `src=`, no
 * `http://` or `https://` anywhere. The page opens from a laptop with no
 * server, no database and no network — which is the whole point of the demo
 * pack. A test pins every one of those properties.
 *
 * De-identification: the patient is only ever initials plus a short id, and
 * every free-text string passes through the REAL `redactReceiptPhi` from
 * `episode-receipt.ts` before it is HTML-escaped. That is the second guard; the
 * first is the action writer's own PHI refusal, asserted in the simulation.
 *
 * Brand (CLAUDE.md): Poppins with an Arial fallback, the signature white → Sky
 * → Peach backdrop, the Coral → Lavender → Sky wave motif, warm status accents
 * (deepened Coral / sand / sage) rather than traffic-light colours, and no
 * changing-coloured left strokes on list rows.
 */

import { redactReceiptPhi } from './episode-receipt';
import { WOUND_PATHWAY_DRAFT_BANNER } from '../lib/wound-pathway';
import { WOUND_MEASURE_FORMULAS } from '../lib/wound-course-metrics';
import type { WoundEpisodeSimulationResult } from '../lib/wound-episode-simulation';
import type { WoundEpisodeWeek } from '../lib/wound-pathway-types';

// ---------------------------------------------------------------------------
// Brand tokens. Straight from CLAUDE.md's MedComm rules.
// ---------------------------------------------------------------------------

const BRAND = {
  sky: '#AFCFF1',
  skyDeep: '#4E7BA6',
  peach: '#FDB6AA',
  coral: '#F27F68',
  coralDeep: '#D2553F',
  coralTint: '#FBE7E0',
  lavender: '#BBBAD9',
  sand: '#B57A43',
  sandTint: '#F8EADB',
  sage: '#4E8C73',
  sageTint: '#E5F0EA',
  ink: '#2E2A28',
  muted: '#7A7370',
  line: '#E6E1DC',
  paper: '#FFFFFF',
} as const;

const FONT_STACK = "'Poppins', Arial, Helvetica, sans-serif";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Every free-text string on the page goes through here: redact, then escape. */
function safe(text: string): string {
  return escapeHtml(redactReceiptPhi(text));
}

function readable(value: string): string {
  return value.replace(/[_-]+/g, ' ');
}

/**
 * The layered wave motif from the landing and chat pages, inline so the page
 * stays self-contained. Coral → Lavender → Sky, decorative only.
 */
function brandWaves(): string {
  return `<svg viewBox="0 0 1200 120" preserveAspectRatio="none" aria-hidden="true" style="display:block;width:100%;height:64px">
    <path d="M0,64 C180,104 360,16 600,44 C840,72 1020,112 1200,76 L1200,0 L0,0 Z" fill="${BRAND.coral}" opacity="0.55"></path>
    <path d="M0,80 C200,44 420,116 640,84 C860,52 1040,92 1200,64 L1200,0 L0,0 Z" fill="${BRAND.lavender}" opacity="0.6"></path>
    <path d="M0,96 C220,68 400,120 660,96 C900,74 1060,110 1200,88 L1200,0 L0,0 Z" fill="${BRAND.sky}" opacity="0.75"></path>
  </svg>`;
}

/** Warm status pill. Never a saturated traffic-light colour, never a left stroke. */
function pill(label: string, tone: 'high' | 'watch' | 'stable' | 'neutral'): string {
  const tones = {
    high: { fg: BRAND.coralDeep, bg: BRAND.coralTint },
    watch: { fg: BRAND.sand, bg: BRAND.sandTint },
    stable: { fg: BRAND.sage, bg: BRAND.sageTint },
    neutral: { fg: BRAND.skyDeep, bg: '#EDF3FA' },
  }[tone];
  return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:13px;font-weight:600;color:${tones.fg};background:${tones.bg}">${escapeHtml(label)}</span>`;
}

function metricTile(label: string, value: string, formula: string | undefined): string {
  const formulaLine = formula
    ? `<div style="margin-top:8px;font-size:12px;line-height:1.5;color:${BRAND.muted}">${safe(formula)}</div>`
    : '';
  return `<div style="flex:1 1 220px;min-width:0;padding:16px;border:1px solid ${BRAND.line};border-radius:14px;background:${BRAND.paper}">
    <div style="font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:${BRAND.muted}">${escapeHtml(label)}</div>
    <div style="margin-top:6px;font-size:26px;font-weight:600;color:${BRAND.skyDeep}">${escapeHtml(value)}</div>
    ${formulaLine}
  </div>`;
}

function bulletList(items: Array<{ summary: string }>, emptyText: string): string {
  if (items.length === 0) {
    return `<p style="margin:4px 0 0;font-size:15px;color:${BRAND.muted}">${escapeHtml(emptyText)}</p>`;
  }
  return `<ul style="margin:4px 0 0;padding-left:20px;font-size:15px;line-height:1.6">${items
    .map((item) => `<li>${safe(item.summary)}</li>`)
    .join('')}</ul>`;
}

function visitChips(week: WoundEpisodeWeek): string {
  if (week.visits.length === 0) {
    return `<span style="font-size:15px;color:${BRAND.muted}">No wound-center visit this week</span>`;
  }
  return week.visits
    .map((visit) => {
      const tone =
        visit.status === 'missed' ? 'high' : visit.status === 'rebooked' ? 'watch' : 'stable';
      const word =
        visit.status === 'attended'
          ? 'kept'
          : visit.status === 'missed'
            ? 'missed'
            : visit.status === 'rebooked'
              ? 'rebooked and kept'
              : 'booked';
      return `<span style="margin-right:8px">${pill(`Visit ${visit.visitIndex} · day ${visit.day} · ${word}`, tone)}</span>`;
    })
    .join('');
}

function weekCard(week: WoundEpisodeWeek): string {
  const handoffs =
    week.handedOff.length === 0
      ? `<p style="margin:4px 0 0;font-size:15px;color:${BRAND.muted}">Nothing handed to staff</p>`
      : `<ul style="margin:4px 0 0;padding-left:20px;font-size:15px;line-height:1.6">${week.handedOff
          .map(
            (handoff) =>
              `<li>${safe(handoff.summary)}<div style="margin-top:2px;color:${BRAND.coralDeep}">→ ${safe(handoff.proposedAction)}</div></li>`
          )
          .join('')}</ul>`;

  const touchpoints =
    week.touchpoints.length === 0
      ? `<span style="font-size:15px;color:${BRAND.muted}">No contacts</span>`
      : week.touchpoints
          .map(
            (touchpoint) =>
              `<span style="margin-right:8px">${pill(`${readable(touchpoint.purpose)} · ${touchpoint.channel} · ${touchpoint.status}`, 'neutral')}</span>`
          )
          .join('');

  return `<section style="margin-top:14px;padding:18px;border:1px solid ${BRAND.line};border-radius:16px;background:${BRAND.paper}">
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;justify-content:space-between">
      <h3 style="margin:0;font-size:18px;color:${BRAND.skyDeep}">Week ${week.week}</h3>
      <span style="font-size:14px;color:${BRAND.muted}">days ${week.fromDay}–${week.toDay}</span>
    </div>
    <div style="margin-top:10px">${visitChips(week)}</div>
    <div style="margin-top:12px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:${BRAND.muted}">Contacts</div>
    <div style="margin-top:4px">${touchpoints}</div>
    <div style="margin-top:12px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:${BRAND.muted}">What Heather found</div>
    ${bulletList(week.found, 'Nothing new found')}
    <div style="margin-top:12px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:${BRAND.muted}">What Heather did</div>
    ${bulletList(week.heatherDid, 'No actions recorded')}
    <div style="margin-top:12px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:${BRAND.muted}">What she handed off</div>
    ${handoffs}
  </section>`;
}

/**
 * One plain sentence a clinician can read off the top of the page.
 */
export function buildWoundCloseOutSentence(result: WoundEpisodeSimulationResult): string {
  const { metrics, ledger } = result;
  const missed =
    metrics.visitsMissed === 0
      ? 'none missed'
      : `${metrics.visitsMissed} missed and ${metrics.missedRecoveredWithin7Days} rebooked within 7 days`;
  return (
    `12 weeks: first visit on day ${String(metrics.firstVisitDay ?? 0)}, ` +
    `${metrics.visitsKept} visits kept, ${missed}, ` +
    `${ledger.found} problems found, ${ledger.closedByHeather} closed by Heather, ` +
    `${ledger.handedOff} handed to staff, ${ledger.stillOpen} still open.`
  );
}

export function renderWoundEpisodeHtml(result: WoundEpisodeSimulationResult): string {
  const { archetype, metrics, ledger, weeks, routing, proposals } = result;

  const closeOutSentence = buildWoundCloseOutSentence(result);

  const tiles = [
    metricTile(
      'First visit kept within 14 days',
      metrics.firstVisitWithin14Days ? `Yes · day ${String(metrics.firstVisitDay)}` : 'No',
      WOUND_MEASURE_FORMULAS.first_visit_kept_14d
    ),
    metricTile(
      'Visits kept',
      `${metrics.visitsKept} of ${metrics.visitsPlanned}`,
      WOUND_MEASURE_FORMULAS.visits_per_patient
    ),
    metricTile(
      'Weekly cadence held',
      metrics.weeklyCadenceHeld
        ? `Yes · longest gap ${String(metrics.longestGapDays ?? 0)} days`
        : `No · longest gap ${String(metrics.longestGapDays ?? 0)} days`,
      WOUND_MEASURE_FORMULAS.weekly_cadence_held
    ),
    metricTile(
      'Same-day concerns reaching the care manager the same day',
      metrics.sameDayEscalations === 0
        ? 'None raised'
        : `${metrics.sameDayEscalationsReachedCareManagerSameDay} of ${metrics.sameDayEscalations}`,
      WOUND_MEASURE_FORMULAS.escalations_same_day
    ),
    metricTile(
      'Closed by Heather',
      `${metrics.closedByHeather} of ${ledger.found}`,
      WOUND_MEASURE_FORMULAS.closed_by_heather
    ),
    metricTile('Handed to staff', String(metrics.handedOff), undefined),
  ].join('');

  const basisLines = routing.decision.basis
    .map(
      (line) =>
        `<li style="margin-top:4px">${safe(line)}</li>`
    )
    .join('');

  const proposalRows =
    proposals.length === 0
      ? `<p style="margin:8px 0 0;font-size:15px;color:${BRAND.muted}">No proposals in this course.</p>`
      : `<ul style="margin:8px 0 0;padding-left:20px;font-size:15px;line-height:1.7">${proposals
          .map(
            (proposal) =>
              `<li><strong>${escapeHtml(readable(proposal.kind))}</strong> — Heather proposed ${safe(proposal.subject)} → care manager approved in one tap → confirmed: ${safe(proposal.verification)}</li>`
          )
          .join('')}</ul>`;

  const weekCards = weeks.map(weekCard).join('');

  const chartNote =
    result.chartNote.trim().length === 0
      ? 'No verified action pairs to document for this course.'
      : result.chartNote;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Wound episode — ${escapeHtml(archetype.patient.initials)} (#${escapeHtml(archetype.patient.shortId)})</title>
</head>
<body style="margin:0;font-family:${FONT_STACK};color:${BRAND.ink};background:linear-gradient(160deg,#FFFFFF 0%,${BRAND.sky} 55%,${BRAND.peach} 100%);background-attachment:fixed">
${brandWaves()}
<main style="max-width:980px;margin:0 auto;padding:24px 16px 56px">

  <div style="padding:14px 16px;border:1px solid ${BRAND.coralDeep};border-radius:12px;background:${BRAND.coralTint};color:${BRAND.coralDeep};font-size:16px;font-weight:600">
    ${escapeHtml(WOUND_PATHWAY_DRAFT_BANNER)}
  </div>

  <p style="margin:20px 0 0;font-size:28px;line-height:1.35;font-weight:600;color:${BRAND.ink}">
    ${escapeHtml(closeOutSentence)}
  </p>

  <section style="margin-top:18px;padding:18px;border:1px solid ${BRAND.line};border-radius:16px;background:${BRAND.paper}">
    <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
      <span style="font-size:20px;font-weight:600">${escapeHtml(archetype.patient.initials)} (#${escapeHtml(archetype.patient.shortId)})</span>
      ${pill(readable(archetype.patient.woundType), 'neutral')}
      ${pill(readable(result.episode.pathway.payerClass), 'neutral')}
      ${pill(`Draft care plan v0 · ${readable(result.pathway.version)}`, 'watch')}
    </div>
    <p style="margin:10px 0 0;font-size:15px;color:${BRAND.muted}">
      ${escapeHtml(archetype.label)} · synthetic patient · ${escapeHtml(archetype.patient.language)}
    </p>
  </section>

  <div style="display:flex;flex-wrap:wrap;gap:12px;margin-top:18px">${tiles}</div>

  <section style="margin-top:18px;padding:18px;border:1px solid ${BRAND.line};border-radius:16px;background:${BRAND.paper}">
    <h2 style="margin:0;font-size:20px;color:${BRAND.skyDeep}">Why ${safe(String(routing.decision.destinationLabel ?? 'this destination'))}</h2>
    <ul style="margin:8px 0 0;padding-left:20px;font-size:15px;line-height:1.6">${basisLines}</ul>
  </section>

  <section style="margin-top:18px;padding:18px;border:1px solid ${BRAND.line};border-radius:16px;background:${BRAND.paper}">
    <h2 style="margin:0;font-size:20px;color:${BRAND.skyDeep}">Proposed, approved, confirmed</h2>
    ${proposalRows}
  </section>

  <h2 style="margin:26px 0 0;font-size:22px;color:${BRAND.ink}">Week by week</h2>
  ${weekCards}

  <section style="margin-top:22px;padding:18px;border:1px solid ${BRAND.line};border-radius:16px;background:${BRAND.paper}">
    <h2 style="margin:0;font-size:20px;color:${BRAND.skyDeep}">Close-out</h2>
    <p style="margin:8px 0 0;font-size:16px;line-height:1.7">
      ${ledger.found} problems found = ${ledger.closedByHeather} closed by Heather
      + ${ledger.closedWithPatient} closed with the patient
      + ${ledger.handedOff} handed to staff
      + ${ledger.stillOpen} still open.
    </p>
    <p style="margin:8px 0 0;font-size:15px;color:${BRAND.muted}">
      Supply gaps closed: ${metrics.suppliesGapsClosed} · rides booked: ${metrics.ridesBooked} ·
      visits missed: ${metrics.visitsMissed} · rebooked within 7 days: ${metrics.missedRecoveredWithin7Days}
    </p>
  </section>

  <section style="margin-top:18px;padding:18px;border:1px solid ${BRAND.line};border-radius:16px;background:${BRAND.paper}">
    <h2 style="margin:0;font-size:20px;color:${BRAND.skyDeep}">Copy-ready chart note</h2>
    <pre style="margin:8px 0 0;padding:14px;border:1px solid ${BRAND.line};border-radius:12px;background:#FBFAF9;font-family:${FONT_STACK};font-size:15px;line-height:1.7;white-space:pre-wrap;word-break:break-word">${safe(chartNote)}</pre>
  </section>

  <p style="margin:24px 0 0;font-size:15px;color:${BRAND.coralDeep};font-weight:600">
    ${escapeHtml(WOUND_PATHWAY_DRAFT_BANNER)}
  </p>
  <p style="margin:6px 0 0;font-size:14px;color:${BRAND.muted}">
    Synthetic demonstration data. No real patient, appointment, ride or supply order is represented.
  </p>

</main>
</body>
</html>`;
}
