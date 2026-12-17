/**
 * Appointment follow-ups — the care-team board (FEATURE_APPOINTMENT_FOLLOWUP).
 *
 * Booking is not the outcome; showing up is. For every appointment on the
 * calendar Heather confirms it with the patient, reminds them the day before
 * and that morning, then asks whether they made it. This page is where the care
 * team watches those loops close — and sees, first, the few that need a person:
 * a patient who said they can't get there, a missed visit to rebook, an answer
 * nobody could get.
 *
 * Read-mostly. The one action is recording the outcome by hand, which goes
 * through the same single-writer state machine Heather uses.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CalendarCheck, CalendarClock, CircleCheck, MessageCircleQuestion } from 'lucide-react';
import { apiFetch } from '../../api';
import { AppointmentLoopCard, type AppointmentLoopView } from './AppointmentLoop';
import { KpiCard, KpiSkeleton, PageHeader, PageShell } from './primitives';
import '../../lib/command-center/tokens.css';

interface BoardSummary {
  upcoming: number;
  awaitingAnswer: number;
  needsAttention: number;
  attended: number;
  missed: number;
  unconfirmed: number;
  closedLoopRate: number | null;
  attendanceRate: number | null;
}

interface Board {
  summary: BoardSummary;
  loops: AppointmentLoopView[];
  lookbackDays: number;
}

type GroupKey = 'attention' | 'upcoming' | 'awaiting' | 'closed';

const GROUPS: Array<{ key: GroupKey; title: string; sub: string; empty: string }> = [
  {
    key: 'attention',
    title: 'Needs you',
    sub: "A patient flagged a barrier, missed a visit, or couldn't be reached for an answer.",
    empty: 'Nothing needs you right now.',
  },
  {
    key: 'upcoming',
    title: 'Coming up',
    sub: 'Heather is confirming and reminding. Nothing to do.',
    empty: 'No upcoming appointments are being followed.',
  },
  {
    key: 'awaiting',
    title: "Waiting on the patient's answer",
    sub: 'The visit has passed and Heather has asked how it went.',
    empty: 'No answers are outstanding.',
  },
  {
    key: 'closed',
    title: 'Closed loops',
    sub: 'Attendance is known.',
    empty: 'No loops have closed yet.',
  },
];

/** The app routes on pathname + popstate (no router) — same helper as PopulationConductor. */
function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function groupOf(loop: AppointmentLoopView): GroupKey | null {
  if (loop.attention) return 'attention';
  if (loop.state === 'upcoming') return 'upcoming';
  if (loop.state === 'attendance_due') return 'awaiting';
  if (loop.state === 'attended' || loop.state === 'missed') return 'closed';
  return null; // cancelled
}

function percent(value: number | null): string {
  return value === null ? 'n/a' : `${Math.round(value * 100)}%`;
}

export default function AppointmentFollowUps() {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<GroupKey | 'all'>('all');

  const load = useCallback(async () => {
    try {
      setBoard(await apiFetch<Board>('/api/appointment-followups'));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load appointment follow-ups');
    }
  }, []);

  useEffect(() => {
    void load();
    // Loops advance on the server every minute; keep the board honest without a reload.
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const grouped = useMemo(() => {
    const map: Record<GroupKey, AppointmentLoopView[]> = { attention: [], upcoming: [], awaiting: [], closed: [] };
    for (const loop of board?.loops ?? []) {
      const key = groupOf(loop);
      if (key) map[key].push(loop);
    }
    // Soonest first where the visit is ahead; most recent first where it is behind.
    map.upcoming.sort((a, b) => a.appointmentAt.localeCompare(b.appointmentAt));
    map.attention.sort((a, b) => a.appointmentAt.localeCompare(b.appointmentAt));
    return map;
  }, [board]);

  const replaceLoop = (updated: AppointmentLoopView) => {
    setBoard((prev) => (prev ? { ...prev, loops: prev.loops.map((l) => (l.id === updated.id ? updated : l)) } : prev));
    void load(); // refresh the summary numbers
  };

  const summary = board?.summary;
  const visibleGroups = GROUPS.filter((g) => filter === 'all' || filter === g.key);

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          eyebrow="Appointment follow-ups · Closed loop"
          title="From booked to attended"
          sub="Heather confirms each appointment, reminds the patient the day before and that morning, then checks they made it. You hear from her when a loop needs you, and when it closes."
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {!board || !summary ? (
          !error && (
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => <KpiSkeleton key={i} />)}
            </div>
          )
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <KpiCard
                eyebrow="Needs you"
                value={summary.needsAttention}
                label="At risk, missed or unconfirmed"
                accent="#D2553F"
                icon={<AlertTriangle size={17} aria-hidden />}
                onClick={() => setFilter('attention')}
              />
              <KpiCard
                eyebrow="Coming up"
                value={summary.upcoming}
                label="Being confirmed and reminded"
                accent="#4E7BA6"
                icon={<CalendarClock size={17} aria-hidden />}
                delay={0.05}
                onClick={() => setFilter('upcoming')}
              />
              <KpiCard
                eyebrow="Waiting on answer"
                value={summary.awaitingAnswer}
                label="Heather asked how it went"
                accent="#B57A43"
                icon={<MessageCircleQuestion size={17} aria-hidden />}
                delay={0.1}
                onClick={() => setFilter('awaiting')}
              />
              <KpiCard
                eyebrow={`Loops closed · ${board.lookbackDays} days`}
                value={percent(summary.closedLoopRate)}
                label={`${summary.attended} attended · ${summary.missed} missed · ${summary.unconfirmed} unconfirmed`}
                accent="#4E8C73"
                icon={<CircleCheck size={17} aria-hidden />}
                delay={0.15}
                onClick={() => setFilter('closed')}
              />
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-2" role="tablist" aria-label="Filter follow-ups">
              {([{ key: 'all', title: 'All' }, ...GROUPS] as Array<{ key: GroupKey | 'all'; title: string }>).map((g) => {
                const active = filter === g.key;
                const count = g.key === 'all' ? null : grouped[g.key].length;
                return (
                  <button
                    key={g.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setFilter(g.key)}
                    className="rounded-full px-3.5 py-1.5 text-sm font-semibold transition-colors"
                    style={{
                      color: active ? '#fff' : 'var(--cc-ink-soft)',
                      background: active ? 'var(--cc-ink)' : 'var(--cc-card)',
                      border: `1px solid ${active ? 'var(--cc-ink)' : 'var(--cc-line-strong)'}`,
                    }}
                  >
                    {g.title}
                    {count !== null && <span style={{ opacity: 0.7 }}> · {count}</span>}
                  </button>
                );
              })}
            </div>

            {board.loops.length === 0 ? (
              <div className="cc-card mt-6 p-8 text-center">
                <CalendarCheck size={28} className="mx-auto" style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
                <p className="mt-3" style={{ fontSize: 16, fontWeight: 600, color: 'var(--cc-ink)' }}>No appointments are being followed yet</p>
                <p className="mx-auto mt-1" style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--cc-ink-soft)', maxWidth: 520 }}>
                  Add an appointment on a patient's profile, or let Heather book one through the coordinator. The loop starts on its own within a couple of minutes.
                </p>
              </div>
            ) : (
              visibleGroups.map((group) => {
                const loops = grouped[group.key];
                // In the "All" view, quiet groups with nothing in them stay out of the way.
                if (loops.length === 0 && filter === 'all' && group.key !== 'attention') return null;
                return (
                  <section key={group.key} className="mt-8" aria-label={group.title}>
                    <h2 style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-ink)' }}>
                      {group.title}
                      <span style={{ color: 'var(--cc-ink-faint)', fontWeight: 500 }}> · {loops.length}</span>
                    </h2>
                    <p className="mt-0.5" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>{group.sub}</p>
                    {loops.length === 0 ? (
                      <p className="mt-3" style={{ fontSize: 14, color: 'var(--cc-ink-faint)' }}>{group.empty}</p>
                    ) : (
                      <div className="mt-3 flex flex-col gap-3">
                        {loops.map((loop) => (
                          <AppointmentLoopCard
                            key={loop.id}
                            loop={loop}
                            showPatient
                            onChanged={replaceLoop}
                            onOpenPatient={(id) => navigate(`/clinician-dashboard/patient/${id}`)}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                );
              })
            )}
          </>
        )}
      </PageShell>
    </div>
  );
}
