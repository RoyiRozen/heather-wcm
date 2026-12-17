/**
 * Appointment follow-up loop — shared pieces (FEATURE_APPOINTMENT_FOLLOWUP).
 *
 * One loop = one appointment walked from "booked" to "did they go?". The track
 * shows five steps — Booked & confirmed · Day-before · Morning-of · Attendance
 * check · Outcome — and is honest about each: a reminder that was skipped reads
 * as skipped, with the reason, never as sent.
 *
 * Used by the care-team board (AppointmentFollowUps) and by the patient
 * profile's Appointments card.
 *
 * Status colour follows the brand rules: sage = happened, sand = waiting /
 * didn't go out, deepened coral = missed or failed, neutral = still to come.
 * Status lives in the node and the pill — no coloured left strokes on rows.
 */
import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, ChevronDown, Clock, HelpCircle, Minus, PhoneCall, X } from 'lucide-react';
import { apiFetch } from '../../api';
import { ActionButton, Avatar } from './primitives';

export type LoopState = 'upcoming' | 'attendance_due' | 'attended' | 'missed' | 'unconfirmed' | 'cancelled';
export type LoopStepStatus =
  | 'sent'
  | 'skipped'
  | 'failed'
  | 'scheduled'
  | 'waiting'
  | 'attended'
  | 'missed'
  | 'unconfirmed'
  | 'cancelled';

export interface LoopStep {
  key: 'confirmation' | 'day_before' | 'morning_of' | 'attendance_check' | 'outcome';
  label: string;
  status: LoopStepStatus;
  at: string | null;
  plannedAt: string | null;
  note: string | null;
  message: string | null;
}

export interface LoopEvent {
  kind: string;
  at: string;
  status: string;
  channel?: 'sms' | 'call' | 'dashboard';
  reason?: string;
  detail?: string;
}

export interface AppointmentLoopView {
  id: string;
  patientId: string;
  patientName: string;
  label: string;
  provider: string | null;
  location: string | null;
  appointmentAt: string;
  timeZone: string;
  state: LoopState;
  attention: 'at_risk' | 'missed' | 'unconfirmed' | null;
  attentionNote: string | null;
  steps: LoopStep[];
  outcome: { value: 'attended' | 'missed'; source: string | null; reason: string | null; detail: string | null; closedAt: string | null } | null;
  hasOpenTask: boolean;
  events: LoopEvent[];
}

type Tone = 'good' | 'wait' | 'bad' | 'neutral';

const TONE: Record<Tone, { fg: string; bg: string; line: string }> = {
  good: { fg: 'var(--cc-green)', bg: 'var(--cc-green-bg)', line: 'var(--cc-green)' },
  wait: { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)', line: 'var(--cc-line-strong)' },
  bad: { fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)', line: 'var(--cc-line-strong)' },
  neutral: { fg: 'var(--cc-ink-faint)', bg: 'var(--cc-paper-2)', line: 'var(--cc-line-strong)' },
};

const STEP_TONE: Record<LoopStepStatus, Tone> = {
  sent: 'good',
  attended: 'good',
  skipped: 'wait',
  waiting: 'wait',
  unconfirmed: 'wait',
  failed: 'bad',
  missed: 'bad',
  scheduled: 'neutral',
  cancelled: 'neutral',
};

const STEP_WORD: Record<LoopStepStatus, string> = {
  sent: 'Sent',
  attended: 'Attended',
  skipped: 'Not sent',
  waiting: 'Waiting',
  unconfirmed: 'Unconfirmed',
  failed: 'Failed',
  missed: 'Missed',
  scheduled: 'Planned',
  cancelled: 'Cancelled',
};

const STATE_PILL: Record<LoopState, { label: string; tone: Tone }> = {
  upcoming: { label: 'Upcoming', tone: 'neutral' },
  attendance_due: { label: 'Waiting on answer', tone: 'wait' },
  attended: { label: 'Loop closed · attended', tone: 'good' },
  missed: { label: 'Missed', tone: 'bad' },
  unconfirmed: { label: 'Unconfirmed', tone: 'wait' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

const MISSED_REASONS = [
  { value: '', label: 'Reason (optional)' },
  { value: 'transportation', label: 'No transportation' },
  { value: 'timing', label: 'Timing conflict' },
  { value: 'cost', label: 'Cost' },
  { value: 'no_provider', label: 'No provider available' },
  { value: 'phone_access', label: 'Phone access' },
  { value: 'insurance', label: 'Insurance' },
  { value: 'other', label: 'Other' },
];

const EVENT_LABELS: Record<string, string> = {
  confirmation: 'Booking confirmation',
  day_before: 'Day-before reminder',
  morning_of: 'Morning-of reminder',
  attendance_check: 'Attendance check',
  attendance_call: 'Attendance call',
  at_risk: 'Patient flagged a barrier',
  outcome: 'Outcome recorded',
  rescheduled: 'Rescheduled',
  cancelled: 'Cancelled',
  care_team_task: 'Task raised for the care team',
};

/** Times are shown patient-local — the clock the reminder actually went out on. */
function formatIn(iso: string | null, timeZone: string, withDay = true): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', {
    timeZone,
    ...(withDay ? { weekday: 'short', month: 'short', day: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
  });
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

function StepIcon({ status }: { status: LoopStepStatus }) {
  const size = 13;
  switch (status) {
    case 'sent':
    case 'attended':
      return <Check size={size} strokeWidth={3} aria-hidden />;
    case 'missed':
    case 'failed':
      return <X size={size} strokeWidth={3} aria-hidden />;
    case 'skipped':
    case 'cancelled':
      return <Minus size={size} strokeWidth={3} aria-hidden />;
    case 'unconfirmed':
      return <HelpCircle size={size} strokeWidth={2.5} aria-hidden />;
    default:
      return <Clock size={size} strokeWidth={2.5} aria-hidden />;
  }
}

export function LoopStatePill({ state }: { state: LoopState }) {
  const { label, tone } = STATE_PILL[state] ?? STATE_PILL.upcoming;
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full font-bold"
      style={{
        color: TONE[tone].fg,
        background: TONE[tone].bg,
        fontSize: 10,
        letterSpacing: '0.06em',
        padding: '3px 9px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </span>
  );
}

/**
 * The five-step track. A row of nodes joined by a rail on wide screens; a plain
 * stacked list on a phone. The rail between two steps turns sage once the
 * earlier one actually happened.
 */
export function AppointmentLoopTrack({ loop }: { loop: AppointmentLoopView }) {
  return (
    <ol className="flex flex-col gap-3 sm:grid sm:grid-cols-5 sm:gap-0" aria-label="Follow-up steps">
      {loop.steps.map((step, index) => {
        const tone = TONE[STEP_TONE[step.status]];
        const previous = loop.steps[index - 1];
        const railColor = previous && STEP_TONE[previous.status] === 'good' ? TONE.good.line : 'var(--cc-line-strong)';
        const when = step.at ?? step.plannedAt;
        return (
          <li key={step.key} className="relative flex min-w-0 items-start gap-3 sm:flex-col sm:gap-2 sm:pr-3" title={step.message ?? step.note ?? undefined}>
            {index > 0 && (
              <span
                aria-hidden
                className="absolute hidden sm:block"
                // From the previous node's right edge to this node's left edge
                // (nodes are 26px, left-aligned in equal-width cells; 4px gaps).
                style={{ top: 12, left: 'calc(-100% + 30px)', width: 'calc(100% - 34px)', height: 2, borderRadius: 1, background: railColor }}
              />
            )}
            <span
              className="relative z-[1] inline-flex shrink-0 items-center justify-center rounded-full"
              style={{ width: 26, height: 26, color: tone.fg, background: tone.bg, border: `1.5px solid ${tone.fg}` }}
            >
              <StepIcon status={step.status} />
            </span>
            <span className="min-w-0">
              <span className="block" style={{ fontSize: 12, fontWeight: 600, color: 'var(--cc-ink)', lineHeight: 1.3 }}>
                {step.label}
              </span>
              <span className="block" style={{ fontSize: 12, color: tone.fg === 'var(--cc-ink-faint)' ? 'var(--cc-ink-soft)' : tone.fg, fontWeight: 600 }}>
                {STEP_WORD[step.status]}
                {when && (
                  <span style={{ color: 'var(--cc-ink-faint)', fontWeight: 500 }}>
                    {' '}· {formatIn(when, loop.timeZone)}
                  </span>
                )}
              </span>
              {step.note && (
                <span className="mt-0.5 block" style={{ fontSize: 12, lineHeight: 1.45, color: 'var(--cc-ink-soft)' }}>
                  {step.note}
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Everything that happened, oldest first — including the exact words Heather sent. */
function LoopTimeline({ loop }: { loop: AppointmentLoopView }) {
  if (loop.events.length === 0) {
    return <p style={{ fontSize: 13, color: 'var(--cc-ink-faint)' }}>Nothing has happened on this loop yet.</p>;
  }
  return (
    <ul className="flex flex-col gap-2.5">
      {loop.events.map((event, index) => (
        <li key={`${event.at}-${index}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className="cc-mono shrink-0" style={{ fontSize: 12, color: 'var(--cc-ink-faint)', minWidth: 132 }}>
            {formatIn(event.at, loop.timeZone)}
          </span>
          <span className="min-w-0" style={{ flex: '1 1 240px' }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--cc-ink)' }}>
              {event.channel === 'call' && <PhoneCall size={12} className="mr-1 inline-block align-[-1px]" aria-hidden />}
              {EVENT_LABELS[event.kind] ?? event.kind}
            </span>
            <span style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
              {' '}· {event.kind === 'outcome' ? (event.reason ?? '').replace(/_/g, ' ') : event.status}
              {event.kind !== 'outcome' && event.reason ? ` (${event.reason.replace(/_/g, ' ')})` : ''}
            </span>
            {event.detail && (
              <span className="mt-0.5 block" style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--cc-ink-soft)', fontStyle: event.status === 'sent' ? 'italic' : 'normal' }}>
                {event.status === 'sent' ? `“${event.detail}”` : event.detail}
              </span>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Close the loop by hand. Shown whenever an answer is still owed. */
function OutcomeActions({ loop, onChanged }: { loop: AppointmentLoopView; onChanged: (loop: AppointmentLoopView) => void }) {
  const [mode, setMode] = useState<'idle' | 'missed'>('idle');
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (outcome: 'attended' | 'missed') => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch<{ loop: AppointmentLoopView }>(`/api/appointment-followups/${loop.id}/outcome`, {
        method: 'PATCH',
        body: JSON.stringify({ outcome, reason: reason || undefined, note: note.trim() || undefined }),
      });
      onChanged(res.loop);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the outcome.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      {mode === 'idle' ? (
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton variant="ghost" disabled={saving} onClick={() => void submit('attended')}>
            <Check size={14} aria-hidden /> Mark attended
          </ActionButton>
          <ActionButton variant="ghost" disabled={saving} onClick={() => setMode('missed')}>
            <X size={14} aria-hidden /> Mark missed
          </ActionButton>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            aria-label="Why the appointment was missed"
            className="rounded-xl px-3 py-2 text-sm outline-none"
            style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-paper)', color: 'var(--cc-ink)' }}
          >
            {MISSED_REASONS.map((r) => (
              <option key={r.value} value={r.value}>{r.label}</option>
            ))}
          </select>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Note (optional)"
            className="min-w-0 rounded-xl px-3 py-2 text-sm outline-none"
            style={{ flex: '1 1 180px', border: '1px solid var(--cc-line-strong)', background: 'var(--cc-paper)', color: 'var(--cc-ink)' }}
          />
          <ActionButton variant="danger" disabled={saving} onClick={() => void submit('missed')}>
            {saving ? 'Saving…' : 'Confirm missed'}
          </ActionButton>
          <ActionButton variant="ghost" disabled={saving} onClick={() => setMode('idle')}>Back</ActionButton>
        </div>
      )}
      {error && (
        <p className="mt-2 text-xs font-semibold" role="alert" style={{ color: 'var(--cc-red)' }}>{error}</p>
      )}
    </div>
  );
}

/** Is the care team still able — and needed — to record the outcome? */
function canRecordOutcome(loop: AppointmentLoopView): boolean {
  if (loop.state === 'attendance_due' || loop.state === 'unconfirmed') return true;
  return loop.state === 'upcoming' && new Date(loop.appointmentAt).getTime() <= Date.now();
}

/**
 * One loop. `showPatient` adds the who (the board); the patient profile omits
 * it. `flat` drops the card chrome for use inside a profile section.
 */
export function AppointmentLoopCard({
  loop,
  showPatient,
  flat,
  onChanged,
  onOpenPatient,
}: {
  loop: AppointmentLoopView;
  showPatient?: boolean;
  flat?: boolean;
  onChanged: (loop: AppointmentLoopView) => void;
  onOpenPatient?: (patientId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const attentionTone = loop.attention === 'missed' ? TONE.bad : TONE.wait;
  const where = [loop.provider, loop.location].filter(Boolean).join(' · ');

  return (
    <article
      className={flat ? 'rounded-xl p-4' : 'cc-card p-5'}
      style={flat ? { background: 'var(--cc-paper-2)', border: '1px solid var(--cc-line)' } : undefined}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          {showPatient && (
            <Avatar
              text={initialsOf(loop.patientName)}
              size={40}
              tier={loop.attention === 'missed' ? 'red' : loop.attention ? 'amber' : loop.state === 'attended' ? 'green' : undefined}
            />
          )}
          <div className="min-w-0">
            {showPatient && (
              <button
                type="button"
                onClick={() => onOpenPatient?.(loop.patientId)}
                className="block max-w-full truncate text-left hover:underline"
                style={{ fontSize: 16, fontWeight: 600, color: 'var(--cc-ink)' }}
              >
                {loop.patientName}
              </button>
            )}
            <div style={{ fontSize: showPatient ? 13 : 14, fontWeight: showPatient ? 500 : 600, color: showPatient ? 'var(--cc-ink-soft)' : 'var(--cc-ink)' }}>
              {loop.label} · {formatIn(loop.appointmentAt, loop.timeZone)}
            </div>
            {where && <div style={{ fontSize: 12, color: 'var(--cc-ink-faint)' }}>{where}</div>}
          </div>
        </div>
        <LoopStatePill state={loop.state} />
      </div>

      {loop.attention && loop.attentionNote && (
        <p
          className="mt-3 rounded-xl px-3.5 py-2.5"
          role="status"
          style={{ fontSize: 13, fontWeight: 500, lineHeight: 1.5, color: attentionTone.fg, background: attentionTone.bg }}
        >
          {loop.attentionNote}
          {loop.hasOpenTask && (
            <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 400 }}> A task is open in this patient's pending items.</span>
          )}
        </p>
      )}

      <div className="mt-4">
        <AppointmentLoopTrack loop={loop} />
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        {canRecordOutcome(loop) ? <OutcomeActions loop={loop} onChanged={onChanged} /> : <span />}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="inline-flex items-center gap-1 text-xs font-semibold"
          style={{ color: 'var(--cc-sky-deep)' }}
        >
          {open ? 'Hide timeline' : `Timeline (${loop.events.length})`}
          <ChevronDown size={13} style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }} aria-hidden />
        </button>
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="timeline"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: 'hidden' }}
          >
            <div className="mt-3 border-t pt-3" style={{ borderColor: 'var(--cc-line)' }}>
              <LoopTimeline loop={loop} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </article>
  );
}
