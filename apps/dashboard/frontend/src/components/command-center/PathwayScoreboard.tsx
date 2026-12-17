/**
 * Pathway Ops scoreboard — "50 patients this week, 3 need a human today."
 *
 * Five tiles fed by `GET /api/heather-activity/pathway-scoreboard`
 * (`apps/api/src/metrics/pathway-scoreboard.ts`, pure): contacted within
 * 24h, resolved with zero touches, escalations + precision, follow-up
 * kept, and minutes saved (labelled "estimated"). No traffic-light colors
 * — brand accents only, `KpiCard` tiles, each with its own definition in
 * a tooltip. Route: /clinician-dashboard/pathway.
 */
import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarCheck,
  Clock3,
  ShieldAlert,
  Timer,
  UserCheck2,
} from 'lucide-react';
import {
  fetchPathwayScoreboard,
  fetchPathwayScoreboardStatus,
  type PathwayScoreboardResponse,
} from '../../api/pathway-scoreboard';
import { KpiCard, KpiSkeleton, PageHeader, PageShell } from './primitives';
import '../../lib/command-center/tokens.css';

function pct(value: number | null): string {
  return value === null ? 'n/a' : `${Math.round(value)}%`;
}

export default function PathwayScoreboard() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [scoreboard, setScoreboard] = useState<PathwayScoreboardResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPathwayScoreboardStatus()
      .then((status) => {
        if (cancelled) return;
        setEnabled(status.enabled);
        if (!status.enabled) return;
        return fetchPathwayScoreboard()
          .then((res) => {
            if (!cancelled) setScoreboard(res);
          })
          .catch(() => {
            if (!cancelled) setError('The pathway scoreboard is unavailable.');
          });
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const header = scoreboard?.header;
  const sub = header
    ? `${header.patientsOnPathway} patients on the pathway this week. ${header.needHumanToday} need a human today.`
    : 'Loading…';

  return (
    <PageShell>
      <PageHeader eyebrow="Clinician Dashboard · pathway" title="Pathway scoreboard" sub={sub} />

      {enabled === false && (
        <p style={{ fontSize: 14, color: 'var(--cc-ink-soft, #7A7370)' }}>
          The pathway scoreboard is not available.
        </p>
      )}

      {error && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
            padding: '12px 14px',
            borderRadius: 12,
            background: '#FBE7E0',
            color: '#D2553F',
            fontSize: 13,
            lineHeight: 1.55,
            marginBottom: 16,
          }}
        >
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
          <span>{error}</span>
        </div>
      )}

      {enabled && !scoreboard && !error && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <KpiSkeleton key={i} />
          ))}
        </div>
      )}

      {enabled && scoreboard && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
          <div title={scoreboard.definitions.contactedWithin24h}>
            <KpiCard
              eyebrow="Contacted within 24h"
              value={pct(scoreboard.tiles.contactedWithin24h.pct)}
              label={`${scoreboard.tiles.contactedWithin24h.num} of ${scoreboard.tiles.contactedWithin24h.den}`}
              accent="#4E7BA6"
              icon={<Clock3 size={17} aria-hidden />}
            />
          </div>
          <div title={scoreboard.definitions.resolvedZeroTouch}>
            <KpiCard
              eyebrow="Resolved, zero touches"
              value={pct(scoreboard.tiles.resolvedZeroTouch.pct)}
              label={`${scoreboard.tiles.resolvedZeroTouch.num} of ${scoreboard.tiles.resolvedZeroTouch.den}`}
              accent="#4E8C73"
              icon={<UserCheck2 size={17} aria-hidden />}
              delay={0.05}
            />
          </div>
          <div title={scoreboard.definitions.escalations}>
            <KpiCard
              eyebrow="Escalations & precision"
              value={pct(scoreboard.tiles.escalations.precisionPct)}
              label={`${scoreboard.tiles.escalations.emergency} emergency · ${scoreboard.tiles.escalations.urgent} urgent · ${scoreboard.tiles.escalations.moderate} moderate`}
              accent="#B57A43"
              icon={<ShieldAlert size={17} aria-hidden />}
              delay={0.1}
            />
          </div>
          <div title={scoreboard.definitions.followUpKept}>
            <KpiCard
              eyebrow="Follow-up kept"
              value={pct(scoreboard.tiles.followUpKept.pct)}
              label={`${scoreboard.tiles.followUpKept.num} of ${scoreboard.tiles.followUpKept.den}`}
              accent="#4E7BA6"
              icon={<CalendarCheck size={17} aria-hidden />}
              delay={0.15}
            />
          </div>
          <div title={scoreboard.definitions.minutesSaved}>
            <KpiCard
              eyebrow="Minutes saved · estimated"
              value={scoreboard.tiles.minutesSaved.minutes}
              label={
                scoreboard.tiles.minutesSaved.unreviewedKindsIgnored.length > 0
                  ? 'Standards not yet validated by the site'
                  : 'This week'
              }
              accent="#4E8C73"
              icon={<Timer size={17} aria-hidden />}
              delay={0.2}
            />
          </div>
        </div>
      )}
    </PageShell>
  );
}
