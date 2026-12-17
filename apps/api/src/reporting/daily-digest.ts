/**
 * Care-team daily digest (CTP #3 Block 5.1, 2026-09-04).
 *
 * Kay and Jeanette, Aug 21, on why the current product has negative value for
 * them: "We don't have the bandwidth to follow up like this." "Is anybody but
 * us reading this?" "It's that gap between picking up on what we've discovered
 * and actually doing something about it."
 *
 * The conclusion the plan draws, and this file implements: a product that hands
 * two overloaded care managers MORE to read is worse than one that hands them
 * nothing. So the digest is not a report. It is three answers a day —
 * what Heather handled, what she is watching, what needs YOU — and the third
 * list is the only one that costs them time.
 *
 * The rule that keeps it that way, enforced here rather than in review: EVERY
 * "needs you" line carries a proposed action. An item with no action is a bug,
 * and `assertEveryNeedsYouHasAction` says so out loud rather than quietly
 * rendering another thing to read.
 *
 * Pure rendering — the caller loads the data and sends. No PDF: the repo has no
 * HTML→PDF library (the weekly evidence pack says so too) and the plan
 * explicitly forbids adding a headless browser, so this is HTML + plain text.
 */

import type { ResolutionRate } from '../metrics/autonomous-resolution';
import { formatResolutionRate } from '../metrics/autonomous-resolution';

export type DigestSection = 'needs_you' | 'heather_handled' | 'watching' | 'stable';

export interface DigestPatientLine {
  /** De-identified the same way the weekly pack is: initials + short id. */
  patientLabel: string;
  patientId: string;
  section: DigestSection;
  /** What happened, in one line. */
  summary: string;
  /** REQUIRED for needs_you: what the care manager should do. */
  proposedAction?: string | null;
  /** One-tap link for that action. */
  actionUrl?: string | null;
  /** watching only: when the next contact is already booked. */
  nextTouchpointAt?: Date | string | null;
}

export interface DigestHeader {
  organizationName: string;
  date: string;
  patientsEnrolled: number;
  callsCompleted: number;
  reachRatePercent: number | null;
  resolution: ResolutionRate;
}

export interface DigestInput {
  header: DigestHeader;
  lines: DigestPatientLine[];
}

/** Section order is the reading order: what needs them first, always. */
export const SECTION_ORDER: DigestSection[] = [
  'needs_you',
  'heather_handled',
  'watching',
  'stable',
];

export const SECTION_TITLES: Record<DigestSection, string> = {
  needs_you: 'Needs you',
  heather_handled: 'Heather handled',
  watching: 'Watching',
  stable: 'Stable',
};

/**
 * Every "needs you" line must carry a proposed action.
 *
 * Throwing is deliberate. The alternative — rendering the line anyway — is how
 * the digest silently becomes another inbox, which is the exact thing Kay and
 * Jeanette said has negative value for them.
 */
export function assertEveryNeedsYouHasAction(lines: DigestPatientLine[]): void {
  const offenders = lines.filter(
    (line) => line.section === 'needs_you' && !line.proposedAction?.trim()
  );
  if (offenders.length > 0) {
    throw new Error(
      `daily digest: ${offenders.length} "needs you" line(s) carry no proposed action (${offenders
        .map((line) => line.patientLabel)
        .join(', ')}). Every line that costs the care team time must say what to do.`
    );
  }
}

/** One patient appears once. The most urgent section they qualify for wins. */
export function dedupePatientLines(lines: DigestPatientLine[]): DigestPatientLine[] {
  const rank = new Map(SECTION_ORDER.map((section, index) => [section, index]));
  const best = new Map<string, DigestPatientLine>();
  for (const line of lines) {
    const existing = best.get(line.patientId);
    if (!existing || (rank.get(line.section) ?? 99) < (rank.get(existing.section) ?? 99)) {
      best.set(line.patientId, line);
    }
  }
  return [...best.values()];
}

export function groupBySection(
  lines: DigestPatientLine[]
): Record<DigestSection, DigestPatientLine[]> {
  const grouped = {
    needs_you: [],
    heather_handled: [],
    watching: [],
    stable: [],
  } as Record<DigestSection, DigestPatientLine[]>;
  for (const line of dedupePatientLines(lines)) grouped[line.section].push(line);
  return grouped;
}

/** The empty-day message. Still sent — silence reads as "the system is down". */
export function buildEmptyDayLine(grouped: Record<DigestSection, DigestPatientLine[]>): string {
  return `Nothing needs you today. Heather handled ${grouped.heather_handled.length}, watching ${grouped.watching.length}, ${grouped.stable.length} stable.`;
}

function formatWhen(value: Date | string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function renderDigestText(input: DigestInput): string {
  assertEveryNeedsYouHasAction(input.lines);
  const grouped = groupBySection(input.lines);
  const { header } = input;

  const out: string[] = [
    `${header.organizationName} — ${header.date}`,
    `${header.patientsEnrolled} enrolled · ${header.callsCompleted} calls yesterday${
      header.reachRatePercent != null ? ` · ${header.reachRatePercent}% reached` : ''
    }`,
    formatResolutionRate(header.resolution),
    '',
  ];

  if (grouped.needs_you.length === 0) {
    out.push(buildEmptyDayLine(grouped), '');
  }

  for (const section of SECTION_ORDER) {
    const lines = grouped[section];
    if (lines.length === 0) continue;
    out.push(`${SECTION_TITLES[section]} (${lines.length})`);
    for (const line of lines) {
      if (section === 'needs_you') {
        out.push(`  - ${line.patientLabel}: ${line.summary}`);
        out.push(`      → ${line.proposedAction}${line.actionUrl ? ` (${line.actionUrl})` : ''}`);
      } else if (section === 'watching') {
        const when = formatWhen(line.nextTouchpointAt);
        out.push(`  - ${line.patientLabel}: ${line.summary}${when ? ` · next contact ${when}` : ''}`);
      } else {
        out.push(`  - ${line.patientLabel}: ${line.summary}`);
      }
    }
    out.push('');
  }

  return out.join('\n').trimEnd();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderDigestHtml(input: DigestInput): string {
  assertEveryNeedsYouHasAction(input.lines);
  const grouped = groupBySection(input.lines);
  const { header } = input;

  const sections = SECTION_ORDER.filter((section) => grouped[section].length > 0)
    .map((section) => {
      const items = grouped[section]
        .map((line) => {
          if (section === 'needs_you') {
            const action = escapeHtml(line.proposedAction ?? '');
            const link = line.actionUrl
              ? ` <a href="${escapeHtml(line.actionUrl)}">Open</a>`
              : '';
            return `<li><strong>${escapeHtml(line.patientLabel)}</strong>: ${escapeHtml(
              line.summary
            )}<br><em>${action}</em>${link}</li>`;
          }
          const when =
            section === 'watching' ? formatWhen(line.nextTouchpointAt) : '';
          return `<li><strong>${escapeHtml(line.patientLabel)}</strong>: ${escapeHtml(
            line.summary
          )}${when ? ` · next contact ${escapeHtml(when)}` : ''}</li>`;
        })
        .join('\n');
      return `<h3>${SECTION_TITLES[section]} (${grouped[section].length})</h3>\n<ul>\n${items}\n</ul>`;
    })
    .join('\n');

  const emptyDay =
    grouped.needs_you.length === 0 ? `<p><strong>${escapeHtml(buildEmptyDayLine(grouped))}</strong></p>` : '';

  return [
    `<h2>${escapeHtml(header.organizationName)} — ${escapeHtml(header.date)}</h2>`,
    `<p>${header.patientsEnrolled} enrolled · ${header.callsCompleted} calls yesterday${
      header.reachRatePercent != null ? ` · ${header.reachRatePercent}% reached` : ''
    }</p>`,
    `<p>${escapeHtml(formatResolutionRate(header.resolution))}</p>`,
    emptyDay,
    sections,
  ]
    .filter(Boolean)
    .join('\n');
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isCareTeamDigestEnabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.FEATURE_CARE_TEAM_DIGEST || '').trim().toLowerCase());
}

export const DEFAULT_DIGEST_SEND_HOUR_LOCAL = 7;

export function getDigestSendHourLocal(): number {
  const raw = Number.parseInt(process.env.DIGEST_SEND_HOUR_LOCAL || '', 10);
  return Number.isFinite(raw) && raw >= 0 && raw <= 23 ? raw : DEFAULT_DIGEST_SEND_HOUR_LOCAL;
}

/** Per-org recipients, following the weekly evidence pack's settings pattern. */
export function digestRecipientsKey(organizationId: string): string {
  return `daily_digest_recipients:${organizationId}`;
}

/** Written AFTER a successful send so a cron re-run cannot double-send. */
export function digestSentKey(organizationId: string, date: string): string {
  return `daily_digest_sent:${organizationId}:${date}`;
}
