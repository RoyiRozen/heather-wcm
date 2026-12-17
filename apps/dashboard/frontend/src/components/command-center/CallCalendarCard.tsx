/**
 * CallCalendarCard — a compact two-week calendar of a patient's scheduled
 * Heather calls, with per-day planning.
 *
 * Layout: one row, two equal (50:50) columns.
 *   • Left  — a two-week calendar. The month name + the visible week-pair
 *             ("Week 1 & 2") are centered at the top; prev/next steps through the
 *             month in two-week windows. Today is shaded; days with calls show a
 *             prominent underline marker; the selected day is filled.
 *   • Right — the calls planned for the selected day (title + reason). A "+" adds
 *             a call for that day; a "–" next to it opens a small popup to delete
 *             all upcoming pending calls. Each pending call also has an "×" to
 *             remove just that one.
 *
 * Self-contained: fetches the patient's protocols and plots every scheduled
 * touchpoint (call/SMS). Add/remove use the existing touchpoint endpoints.
 *
 * Styling follows the command-center brand tokens (Poppins, warm status colors,
 * no changing-colored left strokes) per CLAUDE.md.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Phone,
  MessageSquare,
  Plus,
  Minus,
  X,
} from 'lucide-react';
import {
  getPatientProtocols,
  scheduleAdHocCall,
  deleteTouchpoint,
  deleteUpcomingScheduledCalls,
  type PatientProtocol,
  type ScheduledProtocolTouchpoint,
} from '../../api';
import {
  calendarDayKey,
  checkpointNameOf,
  isRetryTouchpoint,
  protocolDayFromDate,
  protocolDayOf,
} from '../../lib/command-center/protocolDays';
import { CardHeader } from './primitives';
import '../../lib/command-center/tokens.css';

type CalEvent = {
  id: string;
  at: Date;
  channel: 'call' | 'sms';
  title: string;
  reason: string;
  attempt: number;
  status: ScheduledProtocolTouchpoint['status'];
  outcome?: string | null;
  /** The day the template placed this touchpoint on. Null for ad-hoc calls and
   *  for older rows whose snapshot predates the field. */
  protocolDay: number | null;
  /** Second attempt at the same day's call, so the pair is distinguishable. */
  isRetry: boolean;
  /** Position among that calendar day's calls, 1-based. Null for texts. */
  callNumber: number | null;
  /** How many calls that day — a lone call needs no number. */
  callsThatDay: number;
};

const NOT_REACHED = new Set(['no_answer', 'busy', 'voicemail', 'failed', 'wrong_number']);
const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

function startOfDay(d: Date): Date {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  return s;
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function addMonths(d: Date, delta: number): Date {
  return new Date(d.getFullYear(), d.getMonth() + delta, 1);
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

/** Week-grid metadata for a month: the Sunday the grid starts on, how many
 *  Sun–Sat week rows the month spans, and how many two-week pairs that is. */
function monthMeta(month: Date) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const offset = first.getDay();
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const numWeeks = Math.ceil((offset + daysInMonth) / 7);
  const numPairs = Math.max(1, Math.ceil(numWeeks / 2));
  const gridStart = new Date(first);
  gridStart.setDate(1 - offset);
  return { numWeeks, numPairs, gridStart };
}

/** Which two-week pair (0-based) contains the given date within its month. */
function pairContaining(date: Date): number {
  const first = new Date(date.getFullYear(), date.getMonth(), 1);
  const row = Math.floor((first.getDay() + (date.getDate() - 1)) / 7);
  return Math.floor(row / 2);
}

function tpChannel(tp: ScheduledProtocolTouchpoint): 'call' | 'sms' {
  return tp.definitionSnapshot?.channel || tp.channel || 'call';
}
function tpTitle(tp: ScheduledProtocolTouchpoint): string {
  const t = tp.definitionSnapshot?.title;
  if (t && t.trim()) return t.trim();
  const p = tp.definitionSnapshot?.purpose || tp.purpose || '';
  const cleaned = p.replace(/^manual[_-]/i, '').replace(/_/g, ' ').trim();
  return cleaned || (tpChannel(tp) === 'sms' ? 'SMS' : 'Call');
}
function tpReason(tp: ScheduledProtocolTouchpoint): string {
  return (tp.definitionSnapshot?.promptOverride || tp.definitionSnapshot?.messageTemplate || '').trim();
}

/**
 * True when a touchpoint's `title` is just its `purpose` slug title-cased —
 * "hf_postdischarge_call_1" stored as "Hf Postdischarge Call 1". Most seeded
 * touchpoints are like this, so treating any non-empty title as human-authored
 * would show the slug in place of a real checkpoint name.
 */
function isDerivedTitle(title: string, purpose: string): boolean {
  const flatten = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!title || !purpose) return false;
  return flatten(title) === flatten(purpose.replace(/^manual[_-]/i, ''));
}

/** Brand color for an event by its status / outcome. */
function eventColor(ev: CalEvent): { fg: string; bg: string } {
  if (ev.status === 'pending') return { fg: 'var(--cc-sky-deep)', bg: 'rgba(167,207,242,0.30)' };
  if (ev.status === 'skipped' || ev.status === 'cancelled')
    return { fg: 'var(--cc-ink-faint)', bg: 'var(--cc-paper-2)' };
  if (ev.outcome && NOT_REACHED.has(ev.outcome))
    return { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' };
  return { fg: 'var(--cc-green)', bg: 'var(--cc-green-bg)' };
}

function fmtTime(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export default function CallCalendarCard({
  patientId,
  collapsibleId,
  flat = false,
}: {
  patientId: string;
  collapsibleId?: string;
  /** Render without the card chrome, to sit flush inside a larger card. */
  flat?: boolean;
}) {
  const [protocols, setProtocols] = useState<PatientProtocol[]>([]);
  const [loading, setLoading] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);
  const today = startOfDay(new Date());
  const [viewMonth, setViewMonth] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const [weekPair, setWeekPair] = useState(() => pairContaining(today));
  const [selectedDate, setSelectedDate] = useState<Date>(today);

  // Add-a-call form state
  const [adding, setAdding] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftReason, setDraftReason] = useState('');
  const [draftTime, setDraftTime] = useState('09:00');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [confirmingDeleteAll, setConfirmingDeleteAll] = useState(false);
  const deleteAllRef = useRef<HTMLDivElement>(null);

  const collKey = collapsibleId ? `cc-panel-${collapsibleId}` : null;
  const [collOpen, setCollOpen] = useState(() =>
    collKey ? localStorage.getItem(collKey) !== 'false' : true
  );
  const toggleColl = () => {
    if (!collKey) return;
    const next = !collOpen;
    setCollOpen(next);
    localStorage.setItem(collKey, String(next));
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    getPatientProtocols(patientId)
      .then((p) => active && setProtocols(p))
      .catch((err) => console.error('CallCalendarCard load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [patientId, reloadToken]);

  useEffect(() => {
    if (!confirmingDeleteAll) return;
    const onDoc = (e: MouseEvent) => {
      if (deleteAllRef.current && !deleteAllRef.current.contains(e.target as Node)) {
        setConfirmingDeleteAll(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [confirmingDeleteAll]);

  const events = useMemo<CalEvent[]>(() => {
    const out: CalEvent[] = [];
    // The day number comes from the CARE protocol's start, never the ad-hoc
    // one — ad-hoc starts whenever the first one-off call was booked, so
    // counting from it puts a call scheduled today on some unrelated day.
    const careStart =
      protocols.find((p) => p.template?.presetKey && p.template.presetKey !== 'adhoc')?.startDate ??
      protocols.find((p) => p.template?.presetKey !== 'adhoc')?.startDate ??
      null;
    for (const pr of protocols) {
      // Ad-hoc is the implicit protocol the calendar creates for one-off calls;
      // its touchpoints are placed by hand, so their day number means nothing.
      const isAdHoc = pr.template?.presetKey === 'adhoc';
      for (const tp of pr.touchpoints || []) {
        const at = new Date(tp.scheduledAt);
        if (Number.isNaN(at.getTime())) continue;
        const snapshot = tp.definitionSnapshot;
        const channel = tpChannel(tp);
        // Calendar date first: it is the only thing that is true for both a
        // template touchpoint and a call Heather booked mid-conversation. The
        // template's authored dayOffset is the fallback for protocol rows when
        // there is no care protocol to count from.
        const protocolDay =
          protocolDayFromDate(careStart, at) ?? (isAdHoc ? null : protocolDayOf(snapshot));
        // The focus module names the CALL. An SMS on the same day is a heads-up
        // for it, not the checkpoint itself, so it keeps its own name.
        const checkpoint = channel === 'call' ? checkpointNameOf(snapshot) : null;

        const snapTitle = snapshot?.title?.trim() ?? '';
        const snapPurpose = (snapshot?.purpose || tp.purpose || '').trim();
        // A hand-written title beats the checkpoint name; a slug-derived one
        // loses to it.
        const authored = snapTitle && !isDerivedTitle(snapTitle, snapPurpose) ? snapTitle : '';
        // A protocol touchpoint with no focus module is a plain check-in; its
        // purpose slug ("hf_standard_d4_call") is machinery, not a name. Only
        // applied to protocol-scheduled rows — an ad-hoc call keeps its own
        // wording ("Patient Requested Callback"), which is the whole point of it.
        const generic = protocolDay == null ? '' : channel === 'sms' ? 'Reminder text' : 'Check-in';
        out.push({
          id: tp.id,
          at,
          channel,
          title: authored || checkpoint || generic || tpTitle(tp),
          reason: tpReason(tp),
          attempt: tp.attemptNumber ?? 1,
          status: tp.status,
          outcome: tp.outcome ?? null,
          protocolDay,
          isRetry: isRetryTouchpoint(snapshot),
          callNumber: null,
          callsThatDay: 0,
        });
      }
    }

    // Number the CALLS within each calendar day, in the order they happen —
    // "Day 0 · Call 2" for a callback booked during the Day 0 conversation.
    // Texts are not counted: they are heads-ups for a call, not calls.
    const callsByDay = new Map<string, CalEvent[]>();
    for (const ev of out) {
      if (ev.channel !== 'call') continue;
      const key = calendarDayKey(ev.at);
      if (!callsByDay.has(key)) callsByDay.set(key, []);
      callsByDay.get(key)!.push(ev);
    }
    for (const dayCalls of callsByDay.values()) {
      dayCalls.sort((a, b) => a.at.getTime() - b.at.getTime());
      dayCalls.forEach((ev, index) => {
        ev.callNumber = index + 1;
        ev.callsThatDay = dayCalls.length;
      });
    }

    return out;
  }, [protocols]);

  const { numWeeks, numPairs, gridStart } = monthMeta(viewMonth);

  const cells = useMemo(() => {
    const windowStart = addDays(gridStart, weekPair * 14);
    return Array.from({ length: 14 }, (_, i) => addDays(windowStart, i));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gridStart.getTime(), weekPair]);

  const weekA = weekPair * 2 + 1;
  const weekB = weekPair * 2 + 2;
  const weekLabel = weekB <= numWeeks ? `Week ${weekA} & ${weekB}` : `Week ${weekA}`;

  const hasEvents = (d: Date) => events.some((ev) => sameDay(ev.at, d));
  const selectedEvents = useMemo(
    () => events.filter((ev) => sameDay(ev.at, selectedDate)).sort((a, b) => a.at.getTime() - b.at.getTime()),
    [events, selectedDate]
  );
  const upcomingPendingCalls = useMemo(
    () => events.filter((ev) => ev.channel === 'call' && ev.status === 'pending' && ev.at.getTime() >= Date.now()),
    [events]
  );

  const stepWeeks = (dir: -1 | 1) => {
    if (dir === 1) {
      if (weekPair < numPairs - 1) setWeekPair(weekPair + 1);
      else {
        setViewMonth(addMonths(viewMonth, 1));
        setWeekPair(0);
      }
    } else {
      if (weekPair > 0) setWeekPair(weekPair - 1);
      else {
        const prev = addMonths(viewMonth, -1);
        setViewMonth(prev);
        setWeekPair(monthMeta(prev).numPairs - 1);
      }
    }
  };

  const pick = (d: Date) => {
    const dd = startOfDay(d);
    setSelectedDate(dd);
    setAdding(false);
    setConfirmingDeleteAll(false);
    if (dd.getMonth() !== viewMonth.getMonth() || dd.getFullYear() !== viewMonth.getFullYear()) {
      setViewMonth(new Date(dd.getFullYear(), dd.getMonth(), 1));
      setWeekPair(pairContaining(dd));
    }
  };

  const flash = (m: string) => {
    setMsg(m);
    setTimeout(() => setMsg(null), 3000);
  };

  const openAdd = () => {
    setConfirmingDeleteAll(false);
    setDraftTitle('');
    setDraftReason('');
    setDraftTime('09:00');
    setAdding(true);
  };

  const saveAdd = async () => {
    if (!draftTitle.trim() || busy) return;
    const [hh, mm] = draftTime.split(':').map((n) => parseInt(n, 10));
    const at = new Date(selectedDate);
    at.setHours(Number.isFinite(hh) ? hh : 9, Number.isFinite(mm) ? mm : 0, 0, 0);
    setBusy(true);
    try {
      await scheduleAdHocCall(patientId, {
        channel: 'call',
        scheduledAt: at.toISOString(),
        purpose: draftTitle.trim(),
        promptOverride: draftReason.trim() || undefined,
      });
      setAdding(false);
      flash('Call scheduled.');
      setReloadToken((t) => t + 1);
    } catch (e) {
      flash(e instanceof Error ? `Could not schedule: ${e.message}` : 'Could not schedule the call.');
    } finally {
      setBusy(false);
    }
  };

  const removeCall = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await deleteTouchpoint(id);
      flash('Call removed.');
      setReloadToken((t) => t + 1);
    } catch {
      flash('Could not remove the call.');
    } finally {
      setBusy(false);
    }
  };

  const removeAllUpcomingCalls = async () => {
    if (busy || upcomingPendingCalls.length === 0) return;
    setBusy(true);
    try {
      const result = await deleteUpcomingScheduledCalls(patientId);
      setConfirmingDeleteAll(false);
      flash(
        result.deleted === 1
          ? 'Deleted 1 upcoming call.'
          : `Deleted ${result.deleted} upcoming calls.`
      );
      setReloadToken((t) => t + 1);
    } catch {
      flash('Could not delete upcoming calls.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
      className={flat ? '' : 'cc-card p-5'}
    >
      {/* Header — shared CardHeader so it matches Appointments, Care loop, and
          the inline Medications/Demographics panels exactly. */}
      <CardHeader
        icon={<CalendarDays size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
        title="Call schedule"
        collapsible={Boolean(collapsibleId)}
        open={collOpen}
        onToggle={toggleColl}
        className={collOpen ? 'mb-4' : undefined}
      />

      <AnimatePresence initial={false}>
        {collOpen && (
          <motion.div
            key="body"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: 'hidden' }}
          >
            {loading ? (
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2" role="status" aria-label="Loading schedule">
                <div className="cc-skel h-36 rounded-xl" />
                <div className="cc-skel h-36 rounded-xl" />
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 sm:items-start">
                {/* Left — two-week calendar */}
                <div>
                  <div className="mb-2 text-center">
                    <div className="cc-display" style={{ fontSize: 16, fontWeight: 600 }}>
                      {viewMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
                    </div>
                    <div className="mt-0.5 flex items-center justify-center gap-2">
                      <button onClick={() => stepWeeks(-1)} className="rounded-lg p-1.5 transition-colors hover:bg-[var(--cc-sky-bg)]" aria-label="Previous weeks">
                        <ChevronLeft size={16} style={{ color: 'var(--cc-ink-soft)' }} />
                      </button>
                      <span className="cc-eyebrow" style={{ minWidth: 92 }}>{weekLabel}</span>
                      <button onClick={() => stepWeeks(1)} className="rounded-lg p-1.5 transition-colors hover:bg-[var(--cc-sky-bg)]" aria-label="Next weeks">
                        <ChevronRight size={16} style={{ color: 'var(--cc-ink-soft)' }} />
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-7 gap-1">
                    {WEEKDAYS.map((w) => (
                      <div key={w} className="cc-eyebrow text-center" style={{ letterSpacing: '0.08em' }}>{w}</div>
                    ))}
                  </div>

                  <div className="mt-1 grid grid-cols-7 gap-1">
                    {cells.map((d) => {
                      const inMonth = d.getMonth() === viewMonth.getMonth();
                      const isToday = sameDay(d, today);
                      const isSelected = sameDay(d, selectedDate);
                      const marked = hasEvents(d);
                      return (
                        <button
                          key={d.toISOString()}
                          onClick={() => pick(d)}
                          className="relative flex aspect-square items-center justify-center rounded-xl text-[15px] transition-colors hover:outline hover:outline-1 hover:outline-[var(--cc-sky)]"
                          style={{
                            background: isSelected
                              ? 'var(--cc-sky-deep)'
                              : isToday
                                ? 'var(--cc-sky-bg)'
                                : 'transparent',
                            color: isSelected ? '#fff' : inMonth ? 'var(--cc-ink)' : 'var(--cc-ink-faint)',
                            fontWeight: isToday || isSelected ? 700 : 500,
                          }}
                        >
                          {d.getDate()}
                          {marked && (
                            <span
                              style={{
                                position: 'absolute',
                                bottom: 6,
                                left: '50%',
                                transform: 'translateX(-50%)',
                                width: 16,
                                height: 3,
                                borderRadius: 2,
                                background: isSelected ? '#fff' : 'var(--cc-sky-deep)',
                              }}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Right — selected day's planned calls */}
                <div className="min-w-0">
                  <div className="mb-3 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="cc-eyebrow">Scheduled calls</div>
                      <div className="cc-display mt-1" style={{ fontSize: 16, fontWeight: 600, color: 'var(--cc-ink)' }}>
                        {selectedDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
                        {sameDay(selectedDate, today) && (
                          <span className="ml-2 inline-block rounded-full px-2 py-0.5 align-middle text-xs font-semibold" style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}>Today</span>
                        )}
                      </div>
                    </div>
                    <div ref={deleteAllRef} className="relative flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setAdding(false);
                          setConfirmingDeleteAll((open) => !open);
                        }}
                        disabled={busy || upcomingPendingCalls.length === 0}
                        className="flex h-9 w-9 items-center justify-center rounded-[10px] transition-colors hover:bg-[var(--cc-red-bg)] disabled:opacity-40"
                        style={{
                          background: confirmingDeleteAll ? 'var(--cc-red-bg)' : 'var(--cc-card)',
                          color: 'var(--cc-red)',
                          border: '1px solid var(--cc-line)',
                        }}
                        aria-label="Delete all upcoming calls"
                        aria-expanded={confirmingDeleteAll}
                        aria-haspopup="true"
                        title="Delete all upcoming calls"
                      >
                        <Minus size={16} />
                      </button>
                      <button
                        type="button"
                        onClick={() => (adding ? setAdding(false) : openAdd())}
                        className="flex h-9 w-9 items-center justify-center rounded-[10px] transition-colors hover:brightness-95"
                        style={{ background: 'var(--cc-sky-deep)', color: '#fff' }}
                        aria-label={adding ? 'Close add call' : 'Add a call'}
                        title={adding ? 'Close' : 'Add a call'}
                      >
                        {adding ? <X size={16} /> : <Plus size={17} />}
                      </button>
                      {confirmingDeleteAll && (
                        <div
                          className="absolute right-0 top-full z-20 mt-1.5 w-[220px] rounded-xl p-1 shadow-[var(--cc-shadow-md)]"
                          style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line)' }}
                          role="menu"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={removeAllUpcomingCalls}
                            disabled={busy}
                            className="w-full rounded-lg px-3 py-2 text-left text-sm font-semibold transition-colors hover:brightness-95 disabled:opacity-50"
                            style={{ color: 'var(--cc-red)', background: 'var(--cc-red-bg)' }}
                          >
                            Delete all upcoming calls
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {msg && (
                    <div className="mb-3 rounded-[10px] px-3 py-2 text-[13px] font-medium" style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}>
                      {msg}
                    </div>
                  )}

                  {/* Add form */}
                  {adding && (
                    <div className="mb-3 flex flex-col gap-2.5 rounded-xl p-4" style={{ background: 'var(--cc-sky-bg)', border: '1px solid rgba(167,207,242,0.55)' }}>
                      <input
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        placeholder="Call title (e.g. Weight check-in)"
                        autoFocus
                        className="w-full rounded-[10px] px-3 py-2 text-sm"
                        style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-ink)' }}
                      />
                      <input
                        value={draftReason}
                        onChange={(e) => setDraftReason(e.target.value)}
                        placeholder="Reason for the call"
                        className="w-full rounded-[10px] px-3 py-2 text-sm"
                        style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-ink)' }}
                      />
                      <div className="flex items-center gap-2">
                        <input
                          type="time"
                          value={draftTime}
                          onChange={(e) => setDraftTime(e.target.value)}
                          className="rounded-[10px] px-3 py-2 text-sm"
                          style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-ink)' }}
                        />
                        <div className="flex-1" />
                        <button
                          onClick={() => setAdding(false)}
                          className="rounded-[10px] px-3.5 py-2 text-sm font-semibold"
                          style={{ background: 'var(--cc-card)', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line-strong)' }}
                        >
                          Cancel
                        </button>
                        <button
                          onClick={saveAdd}
                          disabled={busy || !draftTitle.trim()}
                          className="rounded-[10px] px-3.5 py-2 text-sm font-semibold text-white disabled:opacity-50"
                          style={{ background: 'var(--cc-sky-deep)' }}
                        >
                          {busy ? 'Adding…' : 'Add call'}
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedEvents.length ? (
                    <div className="cc-scroll flex flex-col overflow-y-auto" style={{ maxHeight: 260 }}>
                      {selectedEvents.map((ev) => {
                        const c = eventColor(ev);
                        const Icon = ev.channel === 'sms' ? MessageSquare : Phone;
                        return (
                          <div
                            key={ev.id}
                            className="flex items-start gap-3 border-b py-3 first:pt-0 last:border-0"
                            style={{ borderColor: 'var(--cc-line)' }}
                          >
                            {/* Flat status-colored icon — matches the divider-row
                                lists elsewhere on the page (Medications,
                                Appointments) rather than a filled chip. */}
                            <Icon size={16} className="mt-0.5 shrink-0" style={{ color: c.fg }} />
                            <div className="min-w-0 flex-1">
                              {/* Day number over the title, the way the test
                                  lab labels a checkpoint: Day 0 / Onboarding. */}
                              {ev.protocolDay != null && (
                                <div className="cc-eyebrow" style={{ color: 'var(--cc-sky-deep)' }}>
                                  Day {ev.protocolDay}
                                  {ev.callNumber != null && ev.callsThatDay > 1 && (
                                    <> · Call {ev.callNumber}</>
                                  )}
                                  {ev.isRetry && (
                                    <span style={{ color: 'var(--cc-ink-soft)' }}> · retry</span>
                                  )}
                                </div>
                              )}
                              <div className="break-words text-[15px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>
                                {ev.title}
                                {ev.attempt > 1 && (
                                  <span className="cc-mono ml-2 text-xs font-bold" style={{ color: 'var(--cc-amber)' }}>
                                    attempt {ev.attempt}
                                  </span>
                                )}
                              </div>
                              {ev.reason && (
                                <div
                                  className="mt-0.5 text-[13px]"
                                  title={ev.reason}
                                  style={{
                                    color: 'var(--cc-ink-soft)',
                                    lineHeight: 1.45,
                                    display: '-webkit-box',
                                    WebkitLineClamp: 2,
                                    WebkitBoxOrient: 'vertical' as const,
                                    overflow: 'hidden',
                                  }}
                                >
                                  {ev.reason}
                                </div>
                              )}
                              <div className="cc-mono mt-1 text-[13px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                                {fmtTime(ev.at)} · {ev.channel === 'sms' ? 'SMS' : 'Call'}
                              </div>
                            </div>
                            {ev.status === 'pending' && (
                              <button
                                onClick={() => removeCall(ev.id)}
                                disabled={busy}
                                className="shrink-0 rounded-lg p-1.5 transition-colors hover:bg-[var(--cc-sky-bg)] disabled:opacity-50"
                                aria-label="Remove this call"
                                title="Remove this call"
                              >
                                <X size={15} style={{ color: 'var(--cc-ink-soft)' }} />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    !adding && (
                      <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                        No calls scheduled for this day.
                      </p>
                    )
                  )}
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
