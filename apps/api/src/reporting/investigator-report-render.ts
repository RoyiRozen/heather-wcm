/**
 * Weekly investigator report: e-mail rendering (FEATURE_WEEKLY_INVESTIGATOR_REPORT, Wave 4).
 *
 * Inline-styled HTML + a plain-text twin + the subject, from a built report
 * (or a stored snapshot). Everything user-provided is escaped. Patients are
 * labelled "J.R. · 3f9a2b1c" (initials + first 8 of the id) unless the site
 * chose full names, in which case the name appears in the label only.
 * Times read "Tue 3:42 PM ET" in the report timezone, never YYYY-MM-DD. No em
 * dashes anywhere. The subject never carries patient details.
 *
 * Gmail clips a message near 100 KB, so above 90 KB the Stable patients are
 * shown one line each and the e-mail says their summaries are in the dashboard.
 */

import type {
  ConversationResult,
  InvestigatorReport,
  PageLanding,
  ReportConversation,
  ReportEscalationLine,
  ReportGroup,
  ReportPatientRow,
  ReportTag,
} from './investigator-report';
import { weekRangeLabel } from './investigator-report';

export type PatientLabelMode = 'initials_id' | 'full_name';

export interface RenderOptions {
  orgName: string;
  groupLabel: string;
  patientLabel: PatientLabelMode;
  /** Only used (and only passed) in full_name mode: patientId -> display name. */
  names?: Map<string, string>;
  /** DASHBOARD_URL || BASE_URL; no link is rendered when empty. */
  dashboardBaseUrl?: string | null;
  replyTo?: string | null;
}

export const HTML_CLIP_LIMIT_BYTES = 90 * 1024;

export const GROUP_LABELS: Record<ReportGroup, string> = {
  all: 'All patients',
  ed: 'Emergency Department',
  ctp: 'Care Transitions (CTP)',
};

export const EMPTY_WEEK_LINE = 'Heather did not speak with any patients in this group this week.';
export const NOT_AN_ALERT_LINE =
  'Urgent and emergency events were sent to the care team when they happened. This email is a weekly summary, not an alert.';
export const FOOTER_LINES = [
  'Tags: Emergency means an emergency escalation this week; Urgent means an urgent or moderate escalation; Stable means no escalation. Results: Escalated, Not reached (no answer, busy or voicemail), Transferred, Ended early (hung up or a connection problem) and Completed; texts show Patient replied or No reply.',
  "Summaries are written by AI from Heather's care notes and checked by rules. Tags come from escalation records, not AI.",
  'This email contains protected health information for the study team. If you received it by mistake, please delete it and reply to let us know.',
  'Manage recipients in the MedComm dashboard under Admin, Investigators.',
  '© 2026 MedComm Health Inc.',
];

const TAG_LABEL: Record<ReportTag, string> = { emergency: 'Emergency', urgent: 'Urgent', stable: 'Stable' };
const TAG_PILL: Record<ReportTag, { fg: string; bg: string }> = {
  emergency: { fg: '#D2553F', bg: '#FBE7E0' },
  urgent: { fg: '#B57A43', bg: '#F8EADB' },
  stable: { fg: '#4E8C73', bg: '#E5F0EA' },
};
const LEVEL_LABEL = { emergency: 'Emergency', urgent: 'Urgent', moderate: 'Moderate' } as const;
/** R2 P2-4: fixed wording for an ED alert nobody was paged for on purpose (after hours or no ED roster). */
export const NOT_PAGED_LABEL = 'not paged (after hours or no ED roster)';
const RESULT_LABEL: Record<ConversationResult, string> = {
  escalated: 'Escalated',
  not_reached: 'Not reached',
  transferred: 'Transferred',
  ended_early: 'Ended early',
  completed: 'Completed',
  patient_replied: 'Patient replied',
  no_reply: 'No reply',
};
const PAGE_LABEL: Record<PageLanding, string> = {
  landed: 'page landed',
  not_landed: 'page did not land',
  pending: 'page pending',
  not_paged: 'not paged, kept on the dashboard',
};

const FONT = "Poppins,Arial,sans-serif";
const INK = '#2B2A29';
const MUTED = '#6F6965';
const SKY_DEEP = '#4E7BA6';
const LINE = '#E6E1DC';

/* --------------------------------------------------------------------------
 * Text helpers
 * ----------------------------------------------------------------------- */

/** Escape for HTML text and attribute values. */
export function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** No em dashes in anything we render, including org names typed by people. */
export function noEmDash(text: string): string {
  return text.replace(/\s*\u2014\s*/g, ', ');
}

function clean(text: string): string {
  return noEmDash(text).replace(/\s+/g, ' ').trim();
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "45 sec", "5 min", "1 hr 5 min". */
export function formatDuration(seconds: number | null): string {
  if (seconds === null) return 'length unknown';
  if (seconds === 0) return '0 min';
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

/** "Tue 3:42 PM ET" in the report timezone. */
export function formatWhen(iso: string, tz: string): string {
  const d = new Date(iso);
  let parts: string;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'shortGeneric',
    }).format(d);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(d);
  }
  return parts.replace(/^(\w{3}),\s*/, '$1 ').replace(/\u202f/g, ' ');
}

function signed(n: number, unit = ''): string {
  if (n === 0) return 'no change';
  return `${n > 0 ? '+' : '−'}${Math.abs(n)}${unit}`;
}

function topic(promptType: string): string {
  return promptType.replace(/[-_]+/g, ' ').trim().toLowerCase();
}

function outcomeLabel(outcome: string): string {
  return outcome.replace(/_/g, ' ');
}

export function patientLabel(row: { patientId: string; initials: string }, opts: RenderOptions): string {
  if (opts.patientLabel === 'full_name') {
    const name = opts.names?.get(row.patientId);
    if (name && name.trim()) return clean(name);
  }
  return `${row.initials} · ${row.patientId.slice(0, 8)}`;
}

function patientUrl(patientId: string, opts: RenderOptions): string | null {
  const base = (opts.dashboardBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/clinician-dashboard/patient/${encodeURIComponent(patientId)}`;
}

function conversationLine(c: ReportConversation, tz: string): string {
  const channel =
    c.channel === 'voice' ? `Call (${c.direction})` : c.channel === 'sms' ? 'Text' : 'Web chat';
  const size = c.channel === 'voice' ? formatDuration(c.seconds) : plural(c.messageCount ?? 0, 'message');
  return `${formatWhen(c.startedAt, tz)} · ${channel} · ${size} · ${RESULT_LABEL[c.result]}`;
}

function escalationHead(e: ReportEscalationLine, tz: string): string {
  const parts = [
    `${LEVEL_LABEL[e.level]} escalation`,
    topic(e.promptType),
    formatWhen(e.createdAt, tz),
    PAGE_LABEL[e.page],
    e.reviewStatus,
  ];
  if (e.dispositionOutcome) parts.push(`outcome: ${outcomeLabel(e.dispositionOutcome)}`);
  return parts.join(' · ');
}

function escalationReason(e: ReportEscalationLine): string {
  const reason = clean(e.reason);
  return reason.length > 240 ? `${reason.slice(0, 237)}...` : reason;
}

export function investigatorReportSubject(report: InvestigatorReport, opts: RenderOptions): string {
  return clean(`Heather weekly report: ${opts.orgName}, ${opts.groupLabel}, ${weekRangeLabel(report.week, report.timezone)}`);
}

/* --------------------------------------------------------------------------
 * Glance (shared numbers)
 * ----------------------------------------------------------------------- */

interface GlanceItem {
  label: string;
  value: string;
  sub?: string;
}

function glanceItems(report: InvestigatorReport): GlanceItem[] {
  const g = report.glance;
  const change = report.previousWeek;
  const items: GlanceItem[] = [
    {
      label: 'Patients spoken with',
      value: String(g.spokenWith),
      sub: `of ${plural(g.activePatients, 'active patient')}${change ? `; ${signed(change.spokenWith)} vs last week` : ''}`,
    },
    { label: 'Not reached', value: String(g.notReached), sub: 'tried, no conversation' },
    {
      label: 'Calls',
      value: `${g.callsReached} of ${g.callsPlaced}`,
      sub: `reached${g.reachPct === null ? '' : `, ${g.reachPct}%`}; ${plural(g.inboundCalls, 'inbound call')}`,
    },
    {
      label: 'Text conversations',
      value: String(g.textConversations),
      sub: `${g.textConversationsWithReply} with a patient reply`,
    },
    {
      label: 'Talk time',
      value: formatDuration(g.totalTalkSeconds),
      sub: `median call ${g.medianCallSeconds === null ? 'n/a' : formatDuration(g.medianCallSeconds)}${
        change ? `; ${signed(Math.round(change.talkSeconds / 60), ' min')} vs last week` : ''
      }`,
    },
    { label: 'Scheduled check-ins', value: `${g.checkInsDone} of ${g.checkInsDue}`, sub: 'done' },
    {
      label: 'Escalations',
      value: String(g.escalations.emergency + g.escalations.urgent + g.escalations.moderate),
      sub: `${g.escalations.emergency} emergency, ${g.escalations.urgent} urgent, ${g.escalations.moderate} moderate${
        change ? `; ${signed(change.escalations)} vs last week` : ''
      }`,
    },
    {
      label: 'Pages not landed',
      value: String(g.escalations.pagesNotLanded),
      sub: `${plural(g.escalations.unreviewed, 'escalation')} still unreviewed`,
    },
    {
      label: 'Patients by tag',
      value: `${g.tags.emergency} / ${g.tags.urgent} / ${g.tags.stable}`,
      sub: 'Emergency / Urgent / Stable',
    },
  ];
  return items;
}

function resultsLine(report: InvestigatorReport): string {
  const order: ConversationResult[] = [
    'completed',
    'escalated',
    'transferred',
    'ended_early',
    'not_reached',
    'patient_replied',
    'no_reply',
  ];
  return order.map((r) => `${RESULT_LABEL[r]} ${report.glance.results[r]}`).join(', ');
}

function byTag(report: InvestigatorReport): Record<ReportTag, ReportPatientRow[]> {
  const out: Record<ReportTag, ReportPatientRow[]> = { emergency: [], urgent: [], stable: [] };
  for (const row of report.patients) out[row.tag].push(row);
  return out;
}

/* --------------------------------------------------------------------------
 * Plain text
 * ----------------------------------------------------------------------- */

export function renderInvestigatorReportText(report: InvestigatorReport, opts: RenderOptions): string {
  const tz = report.timezone;
  const lines: string[] = [
    'Heather weekly report',
    clean(opts.orgName),
    clean(opts.groupLabel),
    weekRangeLabel(report.week, tz, true),
    '',
    NOT_AN_ALERT_LINE,
  ];

  if (report.pagesNotLanded.length) {
    lines.push('', 'PAGES THAT DID NOT LAND');
    for (const p of report.pagesNotLanded) {
      lines.push(
        `- ${patientLabel(p, opts)}: ${LEVEL_LABEL[p.level]}, ${topic(p.promptType)}, ${formatWhen(p.createdAt, tz)}${p.notPaged ? `, ${NOT_PAGED_LABEL}` : ''}`
      );
    }
  }

  lines.push('', 'AT A GLANCE');
  for (const item of glanceItems(report)) lines.push(`- ${item.label}: ${item.value}${item.sub ? ` (${item.sub})` : ''}`);
  lines.push(`- Conversation results: ${resultsLine(report)}`);

  lines.push('');
  if (report.patients.length === 0) {
    lines.push(EMPTY_WEEK_LINE);
  } else {
    const groups = byTag(report);
    for (const tag of ['emergency', 'urgent', 'stable'] as const) {
      if (!groups[tag].length) continue;
      lines.push(`${TAG_LABEL[tag].toUpperCase()} (${groups[tag].length})`, '');
      for (const row of groups[tag]) {
        lines.push(`${patientLabel(row, opts)} [${TAG_LABEL[row.tag]}]${row.optedOutThisWeek ? ' (opted out this week)' : ''}`);
        if (row.summary) lines.push(clean(row.summary));
        for (const c of row.conversations) lines.push(`  ${conversationLine(c, tz)}`);
        lines.push(`  Talk time: ${formatDuration(row.totalTalkSeconds)}`);
        for (const e of row.escalations) {
          lines.push(`  ${escalationHead(e, tz)}`);
          lines.push(`    Reason: ${escalationReason(e)}`);
        }
        const url = patientUrl(row.patientId, opts);
        if (url) lines.push(`  Open in dashboard: ${url}`);
        lines.push('');
      }
    }
  }

  if (report.notReached.length) {
    lines.push('NOT REACHED');
    for (const r of report.notReached) {
      lines.push(`- ${patientLabel(r, opts)}: ${plural(r.tries, 'try', 'tries')}${r.optedOutThisWeek ? ' (opted out this week)' : ''}`);
    }
    lines.push('');
  }

  lines.push('---', ...FOOTER_LINES);
  if (opts.replyTo) lines.push(`Questions: ${opts.replyTo}`);
  return lines.join('\n');
}

/* --------------------------------------------------------------------------
 * HTML
 * ----------------------------------------------------------------------- */

function pill(tag: ReportTag): string {
  const c = TAG_PILL[tag];
  return `<span style="display:inline-block;padding:2px 10px;border-radius:999px;background:${c.bg};color:${c.fg};font-size:12px;font-weight:600">${TAG_LABEL[tag]}</span>`;
}

function sectionTitle(text: string): string {
  return `<h2 style="margin:26px 0 10px;font-size:16px;font-weight:600;color:${INK}">${esc(text)}</h2>`;
}

function glanceHtml(report: InvestigatorReport): string {
  const cells = glanceItems(report).map(
    (item) =>
      `<td style="width:33%;padding:10px 12px;border:1px solid ${LINE};border-radius:12px;vertical-align:top">` +
      `<div style="font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:${MUTED}">${esc(item.label)}</div>` +
      `<div style="font-size:20px;font-weight:600;color:${SKY_DEEP};margin-top:2px">${esc(item.value)}</div>` +
      (item.sub ? `<div style="font-size:12px;color:${MUTED};margin-top:2px">${esc(item.sub)}</div>` : '') +
      `</td>`
  );
  const rows: string[] = [];
  for (let i = 0; i < cells.length; i += 3) rows.push(`<tr>${cells.slice(i, i + 3).join('')}</tr>`);
  return (
    `<table role="presentation" cellspacing="6" style="width:100%;border-collapse:separate">${rows.join('')}</table>` +
    `<p style="margin:6px 0 0;font-size:12.5px;color:${MUTED}">Conversation results: ${esc(resultsLine(report))}</p>`
  );
}

function patientCardHtml(row: ReportPatientRow, report: InvestigatorReport, opts: RenderOptions): string {
  const tz = report.timezone;
  const url = patientUrl(row.patientId, opts);
  const conversations = row.conversations.length
    ? row.conversations
        .map((c) => `<li style="margin:2px 0">${esc(conversationLine(c, tz))}</li>`)
        .join('')
    : `<li style="margin:2px 0">No conversation matched this week</li>`;
  const escalations = row.escalations
    .map(
      (e) =>
        `<div style="margin-top:8px;padding:8px 10px;border-radius:10px;background:#FAF7F4;font-size:13px">` +
        `<div style="font-weight:600;color:${INK}">${esc(escalationHead(e, tz))}</div>` +
        `<div style="color:${MUTED};margin-top:2px">${esc(escalationReason(e))}</div></div>`
    )
    .join('');
  return (
    `<div style="margin:10px 0;padding:14px 16px;border:1px solid ${LINE};border-radius:14px;background:#fff">` +
    `<div style="font-size:15px;font-weight:600;color:${INK}">${esc(patientLabel(row, opts))} &nbsp;${pill(row.tag)}` +
    (row.optedOutThisWeek ? ` <span style="font-size:12px;color:${MUTED};font-weight:400">opted out this week</span>` : '') +
    `</div>` +
    (row.summary
      ? `<p style="margin:8px 0 0;font-size:14px;line-height:1.5;color:${INK}">${esc(clean(row.summary))}</p>` +
        (row.summarySource === 'template'
          ? `<div style="font-size:11px;color:${MUTED};margin-top:2px">Built from call counts and escalation records.</div>`
          : '')
      : '') +
    `<ul style="margin:8px 0 0;padding-left:18px;font-size:13px;color:${INK}">${conversations}</ul>` +
    `<div style="font-size:13px;color:${MUTED};margin-top:4px">Talk time: ${esc(formatDuration(row.totalTalkSeconds))}</div>` +
    escalations +
    (url
      ? `<div style="margin-top:10px"><a href="${esc(url)}" style="color:${SKY_DEEP};font-size:13px;font-weight:600;text-decoration:none">Open in dashboard</a></div>`
      : '') +
    `</div>`
  );
}

function compactRowHtml(row: ReportPatientRow, report: InvestigatorReport, opts: RenderOptions): string {
  const url = patientUrl(row.patientId, opts);
  const label = esc(patientLabel(row, opts));
  const last = row.lastContactAt ? formatWhen(row.lastContactAt, report.timezone) : 'no contact';
  return (
    `<tr><td style="padding:4px 0;font-size:13px">${url ? `<a href="${esc(url)}" style="color:${SKY_DEEP};text-decoration:none">${label}</a>` : label}</td>` +
    `<td style="padding:4px 0;font-size:13px;color:${MUTED}">${row.conversations.length} conv, ${esc(formatDuration(row.totalTalkSeconds))}, last ${esc(last)}</td></tr>`
  );
}

function renderHtml(report: InvestigatorReport, opts: RenderOptions, compactStable: boolean): string {
  const tz = report.timezone;
  const parts: string[] = [];
  parts.push(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Heather weekly report</title></head>` +
      `<body style="margin:0;padding:16px;background-color:#F3F7FC;background-image:linear-gradient(160deg,#ffffff 0%,#AFCFF1 55%,#FDB6AA 100%);font-family:${FONT};color:${INK}">` +
      `<div style="max-width:720px;margin:0 auto;background:#ffffff;border-radius:20px;overflow:hidden">` +
      `<div style="height:8px;background-color:#BBBAD9;background-image:linear-gradient(90deg,#F27F68 0%,#BBBAD9 50%,#A7CFF2 100%)"></div>` +
      `<div style="padding:22px 20px 26px">` +
      `<div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#D2553F;font-weight:600">MedComm</div>` +
      `<h1 style="margin:4px 0 2px;font-size:22px;font-weight:600">Heather weekly report</h1>` +
      `<div style="font-size:14px;color:${MUTED}">${esc(clean(opts.orgName))} · ${esc(clean(opts.groupLabel))} · ${esc(weekRangeLabel(report.week, tz, true))}</div>` +
      `<p style="margin:14px 0 0;padding:10px 12px;border-radius:12px;background:#F2F6FB;font-size:13px;line-height:1.5">${esc(NOT_AN_ALERT_LINE)}</p>`
  );

  if (report.pagesNotLanded.length) {
    parts.push(sectionTitle(`Pages that did not land (${report.pagesNotLanded.length})`));
    parts.push(
      `<div style="padding:10px 12px;border-radius:12px;background:#FBE7E0;font-size:13px;line-height:1.6">` +
        report.pagesNotLanded
          .map(
            (p) =>
              `<div><strong style="color:#D2553F">${esc(LEVEL_LABEL[p.level])}</strong> · ${esc(patientLabel(p, opts))} · ${esc(topic(p.promptType))} · ${esc(formatWhen(p.createdAt, tz))}${p.notPaged ? ` · ${esc(NOT_PAGED_LABEL)}` : ''}</div>`
          )
          .join('') +
        `</div>`
    );
  }

  parts.push(sectionTitle('At a glance'));
  parts.push(glanceHtml(report));

  if (report.patients.length === 0) {
    parts.push(`<p style="margin:22px 0 0;font-size:15px">${esc(EMPTY_WEEK_LINE)}</p>`);
  } else {
    const groups = byTag(report);
    for (const tag of ['emergency', 'urgent', 'stable'] as const) {
      if (!groups[tag].length) continue;
      parts.push(sectionTitle(`${TAG_LABEL[tag]} (${groups[tag].length})`));
      if (tag === 'stable' && compactStable) {
        parts.push(
          `<p style="margin:0 0 6px;font-size:12.5px;color:${MUTED}">This week is long, so Stable patients are shown one line each. Their summaries are in the dashboard.</p>` +
            `<table role="presentation" style="width:100%;border-collapse:collapse">${groups[tag].map((r) => compactRowHtml(r, report, opts)).join('')}</table>`
        );
      } else {
        parts.push(groups[tag].map((r) => patientCardHtml(r, report, opts)).join(''));
      }
    }
  }

  if (report.notReached.length) {
    parts.push(sectionTitle(`Not reached (${report.notReached.length})`));
    parts.push(
      `<table role="presentation" style="width:100%;border-collapse:collapse">` +
        report.notReached
          .map(
            (r) =>
              `<tr><td style="padding:4px 0;font-size:13px">${esc(patientLabel(r, opts))}${r.optedOutThisWeek ? ` <span style="color:${MUTED}">(opted out this week)</span>` : ''}</td><td style="padding:4px 0;font-size:13px;color:${MUTED};text-align:right">${esc(plural(r.tries, 'try', 'tries'))}</td></tr>`
          )
          .join('') +
        `</table>`
    );
  }

  parts.push(
    `<div style="margin-top:26px;padding-top:14px;border-top:1px solid ${LINE};font-size:11.5px;line-height:1.55;color:${MUTED}">` +
      FOOTER_LINES.map((l) => `<div style="margin-top:4px">${esc(l)}</div>`).join('') +
      (opts.replyTo ? `<div style="margin-top:4px">Questions: ${esc(opts.replyTo)}</div>` : '') +
      `</div></div></div></body></html>`
  );
  return parts.join('');
}

export function renderInvestigatorReportHtml(report: InvestigatorReport, opts: RenderOptions): string {
  const full = renderHtml(report, opts, false);
  if (Buffer.byteLength(full, 'utf8') <= HTML_CLIP_LIMIT_BYTES) return full;
  return renderHtml(report, opts, true);
}
