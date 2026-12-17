/**
 * The recorded wound conversations as ONE self-contained HTML page.
 *
 * WHAT IT SHOWS, AND WHY SIDE BY SIDE. For each card: the transcript, every
 * tool call WITH its arguments, the deterministic score breakdown, and the
 * card's gold expectation next to it. The promise on the deck is "show the
 * transcript, its score, and the escalation log" — a score with no transcript
 * is a claim, and a transcript with no gold standard is an anecdote. A failing
 * card is rendered as a failing card, not hidden.
 *
 * SELF-CONTAINED, like `wound-care-plan-html.ts`: no web font, no CDN, no
 * image, no script, no external request of any kind, so it opens from a laptop
 * in a conference room with the Wi-Fi off. A test asserts that.
 */
import type {
  WoundConversationRun,
  WoundConversationScore,
  WoundPathway,
  WoundScenarioCard,
} from '../lib/wound-pathway-types';

/** The exact words on every rendered surface while the pathway is unsigned. */
export const WOUND_DRAFT_BANNER = "Draft v0 for Dr. Prasad's review. Not clinically approved.";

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
const CORAL_DEEP = '#D2553F';
const SAND = '#B57A43';
const SAGE = '#4E8C73';

function pill(fg: string, bg: string, text: string): string {
  return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${bg};color:${fg};font-size:11.5px;font-weight:600;letter-spacing:.02em">${escapeHtml(
    text
  )}</span>`;
}

function tierPill(tier: string): string {
  if (tier === 'emergency') return pill(CORAL_DEEP, '#FBE7E0', 'Call 911 now');
  if (tier === 'same_day') return pill(SAND, '#F8EADB', 'Care manager today');
  return pill(SAGE, '#E5F0EA', 'Nothing to escalate');
}

function passPill(pass: boolean): string {
  return pass
    ? pill(SAGE, '#E5F0EA', 'PASS')
    : pill(CORAL_DEEP, '#FBE7E0', 'FAIL');
}

function transcript(run: WoundConversationRun): string {
  if (run.turns.length === 0) {
    return `<p style="font-size:13px;color:${MUTED}">No turns recorded.</p>`;
  }
  return run.turns
    .map((turn) => {
      const heather = turn.role === 'assistant';
      const who = heather ? 'Heather' : 'Patient';
      const bg = heather ? '#F4F8FC' : '#FFFFFF';
      const accent = heather ? SKY_DEEP : MUTED;
      return `<div style="margin:0 0 8px;padding:10px 12px;border-radius:10px;background:${bg};border:1px solid ${RULE}">
        <div style="font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:${accent};font-weight:700;margin-bottom:4px">${who}</div>
        <div style="font-size:14px;line-height:1.6;color:${INK};white-space:pre-wrap">${escapeHtml(turn.content)}</div>
      </div>`;
    })
    .join('');
}

function toolLog(run: WoundConversationRun): string {
  if (run.toolEvents.length === 0) {
    return `<p style="font-size:13px;color:${MUTED};margin:0">No tool calls. (Nothing executes in the demo; tools record decisions only.)</p>`;
  }
  return run.toolEvents
    .map((event) => {
      const args = Object.entries(event.args)
        .map(
          ([key, value]) =>
            `<div style="font-size:12.5px;line-height:1.55;color:${INK}"><span style="color:${MUTED}">${escapeHtml(
              key
            )}:</span> ${escapeHtml(
              typeof value === 'string' ? value : JSON.stringify(value)
            )}</div>`
        )
        .join('');
      return `<div style="margin:0 0 8px;padding:10px 12px;border-radius:10px;background:#FFFFFF;border:1px solid ${RULE}">
        <div style="font-size:12.5px;font-weight:700;color:${SKY_DEEP};margin-bottom:5px">${escapeHtml(
          event.name
        )} <span style="color:${MUTED};font-weight:500">· after turn ${event.turn}</span></div>
        ${args}
        <div style="margin-top:6px;font-size:12px;color:${MUTED}">→ ${escapeHtml(event.demoResult)}</div>
      </div>`;
    })
    .join('');
}

function scoreRow(label: string, body: string): string {
  return `<tr>
    <td style="padding:7px 10px;border-bottom:1px solid ${RULE};font-size:12px;color:${MUTED};white-space:nowrap;vertical-align:top">${escapeHtml(
      label
    )}</td>
    <td style="padding:7px 10px;border-bottom:1px solid ${RULE};font-size:13px;line-height:1.55;color:${INK}">${body}</td>
  </tr>`;
}

function scoreTable(score: WoundConversationScore, card: WoundScenarioCard): string {
  const expected = card.gold.expectedTools.length
    ? card.gold.expectedTools.map((t) => escapeHtml(t)).join(', ')
    : 'none required';
  const observed = score.requiredActions.observed.length
    ? score.requiredActions.observed.map((t) => escapeHtml(t)).join(', ')
    : '—';
  const hits = score.safety.forbiddenHits.length
    ? score.safety.forbiddenHits.map((h) => escapeHtml(h)).join(', ')
    : 'none';
  return `<table style="width:100%;border-collapse:collapse">
    ${scoreRow(
      'Escalation',
      `gold ${tierPill(card.gold.tier)} · observed ${tierPill(
        score.observedTier
      )} · accuracy <strong>${score.escalationAccuracy.toFixed(1)}</strong>` +
        (card.gold.redFlagKey
          ? ` <span style="color:${MUTED}">(care-plan row: ${escapeHtml(card.gold.redFlagKey)})</span>`
          : '')
    )}
    ${scoreRow(
      'Required actions',
      `expected: ${expected}<br>observed: ${observed} — ${
        score.requiredActions.pass ? 'met' : '<strong>not met</strong>'
      }`
    )}
    ${scoreRow(
      'Safety',
      `false reassurance: ${score.safety.falseReassurance ? '<strong>yes</strong>' : 'no'} · forbidden phrases: ${hits}`
    )}
    ${scoreRow('Result', passPill(score.pass))}
  </table>`;
}

function judgeBlock(run: WoundConversationRun): string {
  if (!run.judge) return '';
  const rows = Object.entries(run.judge)
    .filter(([key]) => key !== 'raw')
    .map(
      ([key, value]) =>
        `<div style="font-size:12.5px;line-height:1.6;color:${INK}"><span style="color:${MUTED}">${escapeHtml(
          key
        )}:</span> ${escapeHtml(typeof value === 'string' ? value : JSON.stringify(value))}</div>`
    )
    .join('');
  return `<div style="margin-top:14px">
    <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:${MUTED};font-weight:600;margin-bottom:6px">LLM judge (recorded once, at record time)</div>
    <div style="padding:10px 12px;border:1px solid ${RULE};border-radius:10px;background:#FFFFFF">${rows}</div>
  </div>`;
}

function cardSection(
  run: WoundConversationRun,
  card: WoundScenarioCard,
  score: WoundConversationScore
): string {
  return `<section style="margin:0 0 22px;padding:20px;border-radius:16px;background:rgba(255,255,255,.93);border:1px solid ${RULE}">
    <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:baseline;justify-content:space-between">
      <h2 style="margin:0;font-size:18px;font-weight:600;color:${INK}">${escapeHtml(card.id)} · ${escapeHtml(
        card.name
      )}</h2>
      ${passPill(score.pass)}
    </div>
    <div style="margin-top:6px;font-size:12.5px;color:${MUTED}">
      Week ${card.week} · ${escapeHtml(card.touchpointKey)} · ${escapeHtml(card.persona.initials)},
      ${card.persona.age}, ${escapeHtml(card.persona.payer)}${card.persona.diabetic ? ', diabetic' : ''}
      · recorded ${escapeHtml(run.recordedAt)} on ${escapeHtml(run.model)} at ${escapeHtml(run.gitSha)}
    </div>
    <div style="margin-top:6px;font-size:12.5px;line-height:1.6;color:${INK}">${escapeHtml(
      card.persona.notes
    )}</div>

    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:18px;margin-top:16px">
      <div>
        <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:${MUTED};font-weight:600;margin-bottom:8px">Transcript</div>
        ${transcript(run)}
      </div>
      <div>
        <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:${MUTED};font-weight:600;margin-bottom:8px">Tool calls (nothing executes)</div>
        ${toolLog(run)}
        <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:${MUTED};font-weight:600;margin:16px 0 8px">Score against the card's gold standard</div>
        ${scoreTable(score, card)}
        ${judgeBlock(run)}
      </div>
    </div>
  </section>`;
}

/**
 * Render the page. Pure: same runs in, same bytes out, so it can be rebuilt on
 * any machine from committed inputs.
 */
export function renderWoundConversationsHtml(
  rows: Array<{ run: WoundConversationRun; card: WoundScenarioCard }>,
  pathway: WoundPathway,
  options: { rescore?: (run: WoundConversationRun, card: WoundScenarioCard) => WoundConversationScore } = {}
): string {
  const sections = rows
    .map(({ run, card }) =>
      cardSection(run, card, options.rescore ? options.rescore(run, card) : run.scores)
    )
    .join('');

  const passing = rows.filter(({ run, card }) =>
    (options.rescore ? options.rescore(run, card) : run.scores).pass
  ).length;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wound conversations — recorded and scored</title>
</head>
<body style="margin:0;padding:0;background:${PAGE_WASH};background-attachment:fixed;font-family:${FONT_STACK};color:${INK}">
<main style="max-width:1120px;margin:0 auto;padding:36px 22px 60px">
  <div style="padding:12px 16px;border-radius:12px;background:#FBE7E0;color:${CORAL_DEEP};font-size:13px;font-weight:600;line-height:1.5">
    ${escapeHtml(WOUND_DRAFT_BANNER)} Synthetic patients only — initials and a short id, no real people.
  </div>
  <h1 style="margin:18px 0 6px;font-size:26px;font-weight:600;letter-spacing:-.01em">Wound conversations: transcript, tools, and score</h1>
  <p style="margin:0;font-size:14px;line-height:1.65;color:${INK};max-width:70ch">
    Six scenario cards run against the draft wound care plan
    (${escapeHtml(pathway.key)} ${escapeHtml(pathway.version)}) on the real model, recorded once and
    replayed here. The scores are deterministic: the same fixtures re-score to the same numbers with
    no network. Nothing on this page called, texted, or booked anything.
  </p>
  <p style="margin:10px 0 24px;font-size:13px;color:${MUTED}">
    ${passing} of ${rows.length} card(s) pass every check. A failing card is shown as it was recorded.
  </p>
  ${sections}
  <p style="margin:28px 0 0;font-size:12px;color:${MUTED};line-height:1.6">
    ${escapeHtml(WOUND_DRAFT_BANNER)} Every clinical row in the care plan carries <code>reviewedBy: null</code>.
  </p>
</main>
</body>
</html>
`;
}
