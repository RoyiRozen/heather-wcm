/**
 * StageTimeline — a sleek one-week strip across the top of the Overview card
 * showing where the patient is in their care, like the day-marks along the
 * spine of a journal:  ·—·—●—◉—○—·—·
 *
 * A fixed seven-day window centred on today. Each day carries:
 *  - a "Day N" protocol-day pill on top;
 *  - a dot for the call schedule (done / today / upcoming / quiet), which glows
 *    red or amber when that day has an UNRESOLVED escalation;
 *  - small bars underneath for the day's escalations — red (emergency) / amber
 *    (urgent/moderate), solid when unresolved and faded once resolved.
 *
 * Hovering (or focusing) a day expands the card downward with that day's
 * assignments, in the same shape as the calendar's scheduled-calls list —
 * "Day X · Call X", the title (Reminder text / Check-in / checkpoint name) and
 * the time, for every call and text, minus the description — followed by the
 * day's escalations.
 *
 * Self-contained for the schedule (fetches the patient's protocols); the page
 * hands in the escalations it already loaded. Self-hiding: nothing renders when
 * there is no schedule.
 */
import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronLeft, ChevronRight, MessageSquare, Phone } from 'lucide-react';
import {
  getPatientProtocols,
  type Escalation,
  type PatientProtocol,
  type ScheduledProtocolTouchpoint,
} from '../../api';
import { protocolDayFromDate } from '../../lib/command-center/protocolDays';

type CallState = 'done' | 'missed' | 'today' | 'upcoming' | 'empty';
type AlertTone = 'red' | 'yellow';

const RED = '#D2553F';
const AMBER = '#B57A43';

interface EscMark {
  tone: AlertTone;
  label: string;
  resolved: boolean;
}

interface ScheduleItem {
  channel: 'call' | 'sms';
  title: string;
  protocolDay: number | null;
  callNumber: number | null;
  callsThatDay: number;
  time: string;
  at: number;
}

interface DayCell {
  weekday: string;
  day: string;
  dateLabel: string;
  isToday: boolean;
  /** Strictly before today's local midnight — shown greyed. */
  isPast: boolean;
  /** Authored protocol day — set ONLY for a named checkpoint (has a callVariant). */
  protocolDay: number | null;
  /** The day has scheduled assignments but is NOT a named checkpoint. */
  hasOtherAssignments: boolean;
  callState: CallState;
  alert: AlertTone | null;
  escalations: EscMark[];
  items: ScheduleItem[];
}

const WINDOW_DAYS = 7;
const LEAD_DAYS = 3;
const MAX_BARS = 4;

function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/**
 * Add n calendar days in local time. DST-safe: adding a fixed 24h in ms lands
 * back on the same local day across a fall-back (e.g. Nov 1), which rendered
 * two "Nov 1" cells and dropped Nov 2. setDate() steps by calendar day instead.
 */
function addLocalDays(base: Date, n: number): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + n);
  return d;
}

function channelOf(tp: ScheduledProtocolTouchpoint): 'call' | 'sms' {
  return tp.definitionSnapshot?.channel ?? 'call';
}

function isDone(tp: ScheduledProtocolTouchpoint): boolean {
  if (tp.status === 'completed') return true;
  const o = (tp.outcome ?? '').toLowerCase();
  return o === 'answered' || o === 'completed';
}

function isMissed(tp: ScheduledProtocolTouchpoint): boolean {
  if (tp.status === 'failed' || tp.status === 'skipped') return true;
  const o = (tp.outcome ?? '').toLowerCase();
  return o === 'no_answer' || o === 'voicemail' || o === 'busy' || o === 'failed';
}

/** A stored title that is just the title-cased purpose slug is machinery, not a name. */
function isDerivedTitle(title: string, purpose: string): boolean {
  const flatten = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!title || !purpose) return false;
  return flatten(title) === flatten(purpose.replace(/^manual[_-]/i, ''));
}

/** Same title priority the calendar uses: authored → checkpoint → generic. */
function titleOf(tp: ScheduledProtocolTouchpoint): string {
  const snap = tp.definitionSnapshot;
  const channel = channelOf(tp);
  const snapTitle = snap?.title?.trim() ?? '';
  const snapPurpose = snap?.purpose?.trim() ?? '';
  const authored = snapTitle && !isDerivedTitle(snapTitle, snapPurpose) ? snapTitle : '';
  const variant = snap?.callVariant?.trim();
  const checkpoint =
    channel === 'call' && variant ? variant.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : '';
  const generic = channel === 'sms' ? 'Reminder text' : 'Check-in';
  return authored || checkpoint || generic;
}

function fmtTime(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function escTone(e: Escalation): AlertTone {
  return e.level === 'emergency' ? 'red' : 'yellow';
}

function escLabel(e: Escalation): string {
  const raw = (e.reason || e.promptType || 'Escalation').trim();
  return raw.length > 44 ? `${raw.slice(0, 43)}…` : raw;
}

export default function StageTimeline({
  patientId,
  escalations = [],
}: {
  patientId: string;
  escalations?: Escalation[];
}) {
  const [protocols, setProtocols] = useState<PatientProtocol[] | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [weekOffset, setWeekOffset] = useState(0);

  useEffect(() => {
    let alive = true;
    getPatientProtocols(patientId)
      .then((p) => alive && setProtocols(p))
      .catch(() => alive && setProtocols([]));
    return () => {
      alive = false;
    };
  }, [patientId]);

  const { days, range, monthYear, hasSchedule } = useMemo(() => {
    const empty = { days: [] as DayCell[], range: '', monthYear: '', hasSchedule: false };
    if (!protocols) return empty;

    const careStart =
      protocols.find((p) => p.template?.presetKey && p.template.presetKey !== 'adhoc')?.startDate ??
      protocols.find((p) => p.template?.presetKey !== 'adhoc')?.startDate ??
      null;

    const touchpoints = protocols
      .flatMap((p) => {
        // Ad-hoc is the implicit protocol the calendar creates for one-off calls;
        // its dayOffset is meaningless, so those never fall back to it (matching
        // CallCalendarCard).
        const isAdHoc = p.template?.presetKey === 'adhoc';
        return (p.touchpoints ?? []).map((tp) => ({ tp, at: new Date(tp.scheduledAt), isAdHoc }));
      })
      .filter(({ at }) => !Number.isNaN(at.getTime()));
    if (touchpoints.length === 0) return empty;

    // Escalations grouped by local day.
    const escByDay = new Map<string, Escalation[]>();
    for (const e of escalations) {
      const at = new Date(e.createdAt);
      if (Number.isNaN(at.getTime())) continue;
      const key = localDayKey(at);
      (escByDay.get(key) ?? escByDay.set(key, []).get(key)!).push(e);
    }

    // Number calls within each day (texts are not counted), like the calendar.
    const callSeqByDay = new Map<string, number>();
    const callsPerDay = new Map<string, number>();
    for (const { tp, at } of touchpoints) {
      if (channelOf(tp) !== 'call') continue;
      const key = localDayKey(at);
      callsPerDay.set(key, (callsPerDay.get(key) ?? 0) + 1);
    }

    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - LEAD_DAYS + weekOffset * WINDOW_DAYS);
    const todayKey = localDayKey(new Date());
    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);

    const cells: DayCell[] = [];
    for (let i = 0; i < WINDOW_DAYS; i += 1) {
      const date = addLocalDays(start, i);
      const key = localDayKey(date);
      const isToday = key === todayKey;
      const isPast = date.getTime() < todayMidnight.getTime();

      const dayTps = touchpoints
        .filter(({ at }) => localDayKey(at) === key)
        .sort((a, b) => a.at.getTime() - b.at.getTime());

      const items: ScheduleItem[] = dayTps.map(({ tp, at, isAdHoc }) => {
        const channel = channelOf(tp);
        let callNumber: number | null = null;
        if (channel === 'call') {
          callNumber = (callSeqByDay.get(key) ?? 0) + 1;
          callSeqByDay.set(key, callNumber);
        }
        const snapDay = tp.definitionSnapshot?.dayOffset;
        // Map STRICTLY to the protocol's own day plan (matching the Test Lab):
        // a real protocol touchpoint shows its authored template day (Day 0, 2,
        // 3… for HF). Ad-hoc / manually-booked calls are not protocol checkpoints,
        // so they get no day at all — this is why the Care stage never invents a
        // "Day 6" the way the calendar's date-based count can. The calendar-date
        // fallback only covers a protocol touchpoint that is somehow missing its
        // authored offset.
        const protocolDay = isAdHoc
          ? null
          : typeof snapDay === 'number' && snapDay >= 0
            ? snapDay
            : protocolDayFromDate(careStart, at);
        return {
          channel,
          title: titleOf(tp),
          protocolDay,
          callNumber,
          callsThatDay: callsPerDay.get(key) ?? 0,
          time: fmtTime(at),
          at: at.getTime(),
        };
      });

      const dayCalls = dayTps.filter(({ tp }) => channelOf(tp) === 'call');
      let callState: CallState = 'empty';
      if (dayCalls.length) {
        const done = dayCalls.some(({ tp }) => isDone(tp));
        const missed = !done && dayCalls.some(({ tp }) => isMissed(tp));
        const upcoming = dayCalls.some(({ tp }) => tp.status === 'pending');
        callState = done ? 'done' : missed ? 'missed' : upcoming ? 'upcoming' : 'empty';
      }
      if (isToday && callState !== 'done' && callState !== 'missed') callState = 'today';

      const dayEsc = escByDay.get(key) ?? [];
      const escalationMarks: EscMark[] = dayEsc.map((e) => ({
        tone: escTone(e),
        label: escLabel(e),
        resolved: e.status === 'resolved',
      }));
      const unresolved = dayEsc.filter((e) => e.status !== 'resolved');
      const alert: AlertTone | null = unresolved.some((e) => escTone(e) === 'red')
        ? 'red'
        : unresolved.some((e) => escTone(e) === 'yellow')
          ? 'yellow'
          : null;

      // The "Day N" pill is only for a NAMED checkpoint — a call that carries a
      // callVariant (onboarding, fill_check, teach_back, gdmt_check, graduation…),
      // the same set the Test Lab surfaces. Plain check-in days (6, 8, 10…) and
      // reminder-text-only days are NOT checkpoints; they get the small blue
      // "assignment" pill under the date instead, like the calendar.
      const namedCall = dayTps.find(
        ({ tp }) => channelOf(tp) === 'call' && !!tp.definitionSnapshot?.callVariant
      );
      let dayProtocolDay: number | null = null;
      if (namedCall) {
        const snapDay = namedCall.tp.definitionSnapshot?.dayOffset;
        dayProtocolDay =
          !namedCall.isAdHoc && typeof snapDay === 'number' && snapDay >= 0
            ? snapDay
            : protocolDayFromDate(careStart, namedCall.at);
      }
      const hasOtherAssignments = items.length > 0 && !namedCall;

      cells.push({
        weekday: date.toLocaleDateString(undefined, { weekday: 'short' }).slice(0, 3),
        day: date.toLocaleDateString(undefined, { day: 'numeric' }),
        dateLabel: date.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }),
        isToday,
        isPast,
        protocolDay: dayProtocolDay,
        hasOtherAssignments,
        callState,
        alert,
        escalations: escalationMarks,
        items,
      });
    }

    const first = new Date(start);
    const last = addLocalDays(start, WINDOW_DAYS - 1);
    const sameMonth = first.getMonth() === last.getMonth();
    const range = `${first.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${last.toLocaleDateString(
      undefined,
      sameMonth ? { day: 'numeric' } : { month: 'short', day: 'numeric' }
    )}`;
    // Month · year from the middle of the shown week, so a week that straddles
    // two months still reads sensibly.
    const mid = addLocalDays(start, 3);
    const monthYear = `${mid.toLocaleDateString(undefined, { month: 'long' })} · ${mid.getFullYear()}`;
    return { days: cells, range, monthYear, hasSchedule: true };
  }, [protocols, escalations, weekOffset]);

  if (!hasSchedule) return null;

  const open = hovered != null ? days[hovered] : null;

  // Past → future wash behind the strip. If today is in view, a muted lavender
  // on the left eases through clear at today into teal on the right; a fully
  // past week is soft lavender, a fully future week soft teal. Both carry a
  // real hue (brand Lavender / a sage-teal) so they read as tints that blend
  // into the card, not a neutral grey that just dulls it. Kept low-alpha.
  const grey = 'rgba(160,158,198,';
  const teal = 'rgba(88,170,168,';
  const todayIdx = days.findIndex((d) => d.isToday);
  let shade: string;
  if (todayIdx >= 0) {
    const mid = ((todayIdx + 0.5) / days.length) * 100;
    // Lavender eases in from the left and thins to nothing by today at the
    // centre; teal does the same in reverse from the right.
    shade = `linear-gradient(to right, ${grey}0.12) 0%, rgba(0,0,0,0) ${mid}%, ${teal}0.12) 100%)`;
  } else if (days.every((d) => d.isPast)) {
    shade = `linear-gradient(to right, ${grey}0.12) 0%, rgba(0,0,0,0) 66%)`;
  } else {
    shade = `linear-gradient(to right, rgba(0,0,0,0) 34%, ${teal}0.12) 100%)`;
  }

  return (
    <div
      className="cc-card px-5 py-4 sm:px-6"
      style={{ fontFamily: 'Poppins, Arial, sans-serif' }}
      onMouseLeave={() => setHovered(null)}
    >
      <div className="relative mb-2 flex items-baseline justify-between">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em]" style={{ color: 'var(--cc-ink-faint)' }}>
          Care stage
        </span>
        {/* Month · year, centred. */}
        <span
          className="absolute left-1/2 -translate-x-1/2 text-[12px] font-semibold"
          style={{ color: 'var(--cc-ink)' }}
        >
          {monthYear}
        </span>
        <span className="text-[11px] font-medium tabular-nums" style={{ color: 'var(--cc-ink-faint)' }}>
          {range}
        </span>
      </div>

      <div className="flex items-start gap-1">
        {/* Previous week. */}
        <button
          type="button"
          onClick={() => {
            setHovered(null);
            setWeekOffset((w) => w - 1);
          }}
          aria-label="Previous week"
          className="mt-5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[rgba(167,207,242,0.22)]"
          style={{ color: 'var(--cc-ink-soft)' }}
        >
          <ChevronLeft size={18} />
        </button>

        <div className="relative flex flex-1 items-start justify-between">
          {/* A single soft wash behind the week rather than per-day tints:
              greyed toward the past, a faint bluish-green toward the upcoming
              days, fading to nothing around today. The vertical mask fades its
              top and bottom edges out so it reads as a shade blended into the
              card, not a block. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 z-0 rounded-xl"
            style={{
              background: shade,
              WebkitMaskImage:
                'linear-gradient(to bottom, transparent, #000 30%, #000 70%, transparent)',
              maskImage:
                'linear-gradient(to bottom, transparent, #000 30%, #000 70%, transparent)',
            }}
          />
          {days.map((d, i) => {
          const active = hovered === i;
          return (
            <button
              key={i}
              type="button"
              aria-label={d.dateLabel}
              aria-expanded={active}
              onMouseEnter={() => setHovered(i)}
              onFocus={() => setHovered(i)}
              className="group relative z-10 flex flex-1 cursor-default flex-col items-center rounded-lg pb-1 outline-none transition-colors"
              style={{ background: active ? 'rgba(167,207,242,0.14)' : 'transparent' }}
            >
              {/* Day-of-protocol pill on top. */}
              <span className="mb-1 flex h-[20px] items-center">
                {d.protocolDay != null && (
                  <span
                    className="rounded-full px-2 py-0.5 text-[11px] font-bold leading-none"
                    style={{ background: 'rgba(167,207,242,0.34)', color: '#4E7BA6' }}
                  >
                    Day {d.protocolDay}
                  </span>
                )}
              </span>

              {/* Date — today is a filled sky badge with a halo so it clearly
                  stands out; other days are a plain number. */}
              <span className="flex h-[32px] items-center justify-center">
                {d.isToday ? (
                  <span
                    className="flex h-[32px] w-[32px] items-center justify-center rounded-full text-[16px] font-bold tabular-nums text-white transition-transform group-hover:scale-110"
                    style={{ background: '#4E7BA6', boxShadow: '0 0 0 3px rgba(167,207,242,0.5)' }}
                  >
                    {d.day}
                  </span>
                ) : (
                  <span className="text-[16px] font-semibold tabular-nums" style={{ color: 'var(--cc-ink-soft)' }}>
                    {d.day}
                  </span>
                )}
              </span>
              <span
                className="mt-1 text-[11px] uppercase tracking-wide"
                style={{ color: d.isToday ? 'var(--cc-sky-deep)' : 'var(--cc-ink-faint)', fontWeight: d.isToday ? 700 : 500 }}
              >
                {d.weekday}
              </span>

              {/* Marker row: a small blue pill when the day has assignments that
                  are not a named checkpoint (plain check-ins / texts) — like the
                  calendar's event dot — plus any escalation bars. */}
              <span className="mt-1.5 flex h-[5px] items-center justify-center gap-[3px]">
                {d.hasOtherAssignments && (
                  <span className="block h-[4px] w-[11px] rounded-full" style={{ background: 'var(--cc-sky-deep)' }} />
                )}
                {d.escalations.slice(0, MAX_BARS).map((e, j) => (
                  <span
                    key={j}
                    className="block h-[4px] w-[5px] rounded-[1px]"
                    style={{ background: e.tone === 'red' ? RED : AMBER, opacity: e.resolved ? 0.35 : 1 }}
                  />
                ))}
              </span>
            </button>
          );
        })}
        </div>

        {/* Next week. */}
        <button
          type="button"
          onClick={() => {
            setHovered(null);
            setWeekOffset((w) => w + 1);
          }}
          aria-label="Next week"
          className="mt-5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[rgba(167,207,242,0.22)]"
          style={{ color: 'var(--cc-ink-soft)' }}
        >
          <ChevronRight size={18} />
        </button>
      </div>

      {/* The card expands downward with the hovered day's assignments. */}
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="stage-detail"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <DayDetail day={open} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function DayDetail({ day }: { day: DayCell }) {
  const nothing = day.items.length === 0 && day.escalations.length === 0;
  return (
    <div className="mt-4 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
      <div className="mb-3 flex items-center justify-between gap-3">
        <span className="cc-eyebrow" style={{ color: 'var(--cc-ink-faint)' }}>
          Assignments
        </span>
        <span className="text-[13px] font-semibold" style={{ color: day.isToday ? 'var(--cc-sky-deep)' : 'var(--cc-ink)' }}>
          {day.dateLabel}
          {day.isToday && (
            <span
              className="ml-2 rounded-full px-2 py-0.5 align-middle text-[11px] font-semibold"
              style={{ background: 'var(--cc-sky-bg, #edf3f8)', color: '#4E7BA6' }}
            >
              Today
            </span>
          )}
        </span>
      </div>

      {nothing ? (
        <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          No calls, texts, or alerts on this day.
        </p>
      ) : (
        // Left-to-right chips that wrap, so a busy day stays compact.
        <div className="flex flex-wrap gap-3">
          {day.items.map((it, j) => {
            const Icon = it.channel === 'sms' ? MessageSquare : Phone;
            return (
              <div
                key={`i${j}`}
                className="flex items-center gap-3 rounded-xl border px-3.5 py-2.5"
                style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}
              >
                <Icon size={15} className="shrink-0" style={{ color: 'var(--cc-sky-deep)' }} />
                <div className="flex min-w-0 flex-col gap-1">
                  {it.protocolDay != null && (
                    <span className="text-[9.5px] font-bold uppercase tracking-wide" style={{ color: 'var(--cc-sky-deep)' }}>
                      Day {it.protocolDay}
                      {it.channel === 'call' && it.callNumber != null && it.callsThatDay > 1 && <> · Call {it.callNumber}</>}
                    </span>
                  )}
                  <span className="whitespace-nowrap text-[13px] font-semibold leading-none" style={{ color: 'var(--cc-ink)' }}>
                    {it.title}
                  </span>
                  <span className="cc-mono text-[11px] font-medium leading-none" style={{ color: 'var(--cc-ink-soft)' }}>
                    {it.time} · {it.channel === 'sms' ? 'SMS' : 'Call'}
                  </span>
                </div>
              </div>
            );
          })}
          {day.escalations.map((e, j) => (
            <div
              key={`e${j}`}
              className="flex items-center gap-3 rounded-xl border px-3.5 py-2.5"
              style={{
                borderColor: e.resolved ? 'var(--cc-line)' : e.tone === 'red' ? RED : AMBER,
                background: 'var(--cc-card)',
              }}
            >
              <span
                aria-hidden
                className="h-[10px] w-[10px] shrink-0 rounded-full"
                style={{ background: e.tone === 'red' ? RED : AMBER, opacity: e.resolved ? 0.45 : 1 }}
              />
              <div className="flex min-w-0 flex-col gap-1">
                <span className="whitespace-nowrap text-[13px] font-semibold leading-none" style={{ color: 'var(--cc-ink)' }}>
                  {e.label}
                </span>
                <span className="text-[11px] font-semibold leading-none" style={{ color: e.resolved ? '#4E8C73' : e.tone === 'red' ? RED : AMBER }}>
                  {e.resolved ? 'resolved' : 'unresolved'}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

