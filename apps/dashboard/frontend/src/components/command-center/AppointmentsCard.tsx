/**
 * Appointments — patient profile section.
 *
 * Shows the merged upcoming view (clinic appointments + approved scheduled
 * appointments + scheduled_visit protocol anchors) and lets a care manager book
 * a home visit or follow-up inline. CM entries are written as `cm_scheduled`
 * and confirmed — a care manager entering a visit IS the confirmation.
 *
 * With FEATURE_APPOINTMENTS_CONTEXT on, everything listed here flows into
 * Heather's call context, so she can reference the visit instead of asking
 * whether one is scheduled. The card itself is always available: entering an
 * appointment is safe regardless of whether Heather is told about it yet.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { CalendarDays, Clock, Pencil, Plus, X } from 'lucide-react';
import {
  api,
  type AppointmentAttendanceView,
  type CoordinatorBookingView,
  type ScheduledAppointment,
  type UpcomingAppointmentView,
} from '../../api';
import { apiFetch } from '../../api';
import { AppointmentLoopCard, type AppointmentLoopView } from './AppointmentLoop';
import { ActionButton, CardHeader } from './primitives';

/** One-line, human status for the latest coordinator booking request. */
function coordinatorBookingLabel(b: CoordinatorBookingView): string {
  switch (b.status) {
    case 'awaiting_call':
      return 'Coordinator call queued. Availability captured.';
    case 'calling':
      return 'Calling the coordinator to book…';
    case 'booked':
      return `Booked by coordinator${b.bookedSlotLabel ? `: ${b.bookedSlotLabel}` : ''}.`;
    case 'offered':
      return 'Coordinator offered times. Care team to confirm.';
    case 'unreachable':
      return 'Coordinator not reached. Handed to the care team.';
    default:
      return b.status;
  }
}

/** Barrier-reason code → plain-language phrase for the attendance record. */
const ATTENDANCE_REASON_LABELS: Record<string, string> = {
  transportation: 'no transportation',
  timing: 'timing conflict',
  cost: 'cost',
  no_provider: 'no provider available',
  phone_access: 'phone access',
  insurance: 'insurance',
  other: 'other reason',
};

const APPOINTMENT_TYPES = [
  { value: 'home_visit', label: 'Home visit' },
  { value: 'follow_up', label: 'Follow-up appointment' },
  { value: 'lab', label: 'Lab work' },
  { value: 'specialist', label: 'Specialist' },
  { value: 'imaging', label: 'Imaging' },
];

const fieldStyle: React.CSSProperties = {
  border: '1px solid var(--cc-line-strong)',
  background: 'var(--cc-card)',
  color: 'var(--cc-ink)',
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="cc-eyebrow">{label}</span>
      {children}
    </label>
  );
}

/** Sage for confirmed, sand for needs-confirming — warm brand accents only. */
function ConfirmationPill({ confirmed }: { confirmed: boolean }) {
  return (
    <span
      className="cc-mono inline-flex shrink-0 items-center rounded-full font-bold"
      style={{
        color: confirmed ? 'var(--cc-green)' : 'var(--cc-amber)',
        background: confirmed ? 'var(--cc-green-bg)' : 'var(--cc-amber-bg)',
        fontSize: 12,
        letterSpacing: '0.05em',
        padding: '3px 10px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
    >
      {confirmed ? 'Confirmed' : 'Unconfirmed'}
    </span>
  );
}

function formatWhen(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Date not recorded';
  return date.toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    // Render in the patient's timezone so the time matches the reminder texts;
    // falling back to the viewer's browser tz only when we don't have one.
    ...(timeZone ? { timeZone } : {}),
  });
}

/** "Sep 12" — date only, for the attendance record. */
function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'date not recorded';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** Local datetime string for <input type="datetime-local">. */
function toLocalInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

export default function AppointmentsCard({ patientId }: { patientId: string }) {
  const [upcoming, setUpcoming] = useState<UpcomingAppointmentView[]>([]);
  const [timeZone, setTimeZone] = useState<string | undefined>(undefined);
  const [editable, setEditable] = useState<ScheduledAppointment[]>([]);
  const [attendance, setAttendance] = useState<AppointmentAttendanceView[]>([]);
  const [coordinatorPhone, setCoordinatorPhone] = useState<string | null>(null);
  const [coordinatorBooking, setCoordinatorBooking] = useState<CoordinatorBookingView | null>(null);
  const [editingCoordinator, setEditingCoordinator] = useState(false);
  const [coordinatorDraft, setCoordinatorDraft] = useState('');
  const [savingCoordinator, setSavingCoordinator] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Follow-up loops (FEATURE_APPOINTMENT_FOLLOWUP). Flag off → the route 404s
  // and the section simply never appears.
  const [loops, setLoops] = useState<AppointmentLoopView[]>([]);

  const [formOpen, setFormOpen] = useState(false);
  const [appointmentType, setAppointmentType] = useState('home_visit');
  const [when, setWhen] = useState('');
  const [provider, setProvider] = useState('');
  const [location, setLocation] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  // Nov 6, 2026: the add form doubles as the edit form for a care-team appointment.
  const [editingId, setEditingId] = useState<string | null>(null);

  const load = useCallback(() => {
    let active = true;
    api
      .getPatientAppointments(patientId)
      .then((r) => {
        if (!active) return;
        setUpcoming(r.upcoming || []);
        setTimeZone(r.timeZone);
        setEditable(r.scheduledAppointments || []);
        setAttendance(r.attendance || []);
        setCoordinatorPhone(r.coordinatorPhone ?? null);
        setCoordinatorBooking(r.coordinatorBooking ?? null);
        setLoadError(null);
      })
      .catch((err) => {
        if (!active) return;
        console.error('Failed to load appointments', err);
        setLoadError('Could not load appointments.');
      })
      .finally(() => active && setLoading(false));
    apiFetch<{ loops: AppointmentLoopView[] }>(`/api/appointment-followups/patients/${patientId}`)
      .then((r) => active && setLoops(r.loops || []))
      .catch(() => active && setLoops([]));
    return () => {
      active = false;
    };
  }, [patientId]);

  useEffect(() => {
    setLoading(true);
    return load();
  }, [load]);

  const resetForm = () => {
    setAppointmentType('home_visit');
    // Default to tomorrow at 10am — the common case for a CM booking a visit.
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(10, 0, 0, 0);
    setWhen(toLocalInputValue(tomorrow));
    setProvider('');
    setLocation('');
    setFormError(null);
    setEditingId(null);
  };

  const openEdit = (appointment: ScheduledAppointment) => {
    setAppointmentType(appointment.appointmentType);
    setWhen(appointment.confirmedDate ? toLocalInputValue(new Date(appointment.confirmedDate)) : '');
    setProvider(appointment.provider ?? '');
    setLocation(appointment.location ?? '');
    setFormError(null);
    setEditingId(appointment.id);
    setFormOpen(true);
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!when || saving) return;
    setSaving(true);
    setFormError(null);
    try {
      if (editingId) {
        await api.updatePatientAppointment(patientId, editingId, {
          appointmentType,
          date: new Date(when).toISOString(),
          provider: provider.trim() || null,
          location: location.trim() || null,
        });
      } else {
        await api.addPatientAppointment(patientId, {
          appointmentType,
          date: new Date(when).toISOString(),
          provider: provider.trim() || undefined,
          location: location.trim() || undefined,
        });
      }
      setFormOpen(false);
      resetForm();
      load();
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : editingId ? 'Could not save the appointment.' : 'Could not add the appointment.'
      );
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = async (appointment: ScheduledAppointment) => {
    const label =
      APPOINTMENT_TYPES.find((t) => t.value === appointment.appointmentType)?.label ??
      appointment.appointmentType;
    if (
      !window.confirm(
        `Cancel this ${label.toLowerCase()}? Heather will stop referencing it on calls.`
      )
    ) {
      return;
    }
    setCancellingId(appointment.id);
    try {
      await api.updatePatientAppointment(patientId, appointment.id, { cancel: true });
      load();
    } catch (err) {
      console.error('Failed to cancel appointment', err);
      setLoadError('Could not cancel the appointment. Try again.');
    } finally {
      setCancellingId(null);
    }
  };

  // Only CM-owned rows are cancellable from here; clinic appointments and
  // protocol anchors are owned elsewhere and shown read-only.
  const cancellableById = new Map(
    editable
      .filter((a) => a.status === 'confirmed' || a.status === 'approved')
      .map((a) => [`${a.confirmedDate}|${a.appointmentType}`, a])
  );

  const handleSaveCoordinator = async () => {
    if (savingCoordinator) return;
    setSavingCoordinator(true);
    try {
      const res = await api.setPatientCoordinatorPhone(patientId, coordinatorDraft.trim() || null);
      setCoordinatorPhone(res.coordinatorPhone ?? null);
      setEditingCoordinator(false);
    } catch (err) {
      console.error('Failed to save coordinator number', err);
      setLoadError('Could not save the coordinator number. Try again.');
    } finally {
      setSavingCoordinator(false);
    }
  };

  const findCancellable = (item: UpcomingAppointmentView): ScheduledAppointment | undefined => {
    if (item.source !== 'scheduled_appointment') return undefined;
    for (const [, appointment] of cancellableById) {
      if (!appointment.confirmedDate) continue;
      if (new Date(appointment.confirmedDate).getTime() === new Date(item.date).getTime()) {
        return appointment;
      }
    }
    return undefined;
  };

  return (
    <div>
      <CardHeader
        icon={<CalendarDays size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
        title="Appointments"
        count={upcoming.length > 0 ? upcoming.length : undefined}
        action={
          !formOpen ? (
            <button
              onClick={() => {
                resetForm();
                setFormOpen(true);
              }}
              className="inline-flex items-center gap-1 text-[13px] font-semibold hover:underline"
              style={{ color: 'var(--cc-sky-deep)' }}
            >
              <Plus size={14} /> Add appointment
            </button>
          ) : undefined
        }
      />
      <p className="mb-4 mt-1 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
        Upcoming visits from the care team's calendar. Home visits entered here are what Heather
        references on calls.
      </p>

      {/* Coordinator / navigator number — used by the autonomous booking flow. */}
      <div
        className="mb-4 rounded-xl px-4 py-3"
        style={{ background: 'var(--cc-sky-bg)', border: '1px solid rgba(167,207,242,0.55)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="cc-eyebrow">Coordinator / navigator</span>
          {!editingCoordinator && (
            <button
              onClick={() => {
                setCoordinatorDraft(coordinatorPhone ?? '');
                setEditingCoordinator(true);
              }}
              className="text-[13px] font-semibold hover:underline"
              style={{ color: 'var(--cc-sky-deeper)' }}
            >
              {coordinatorPhone ? 'Edit' : 'Add number'}
            </button>
          )}
        </div>
        {editingCoordinator ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              type="tel"
              value={coordinatorDraft}
              onChange={(e) => setCoordinatorDraft(e.target.value)}
              placeholder="(212) 555-0199"
              className="min-w-0 flex-1 rounded-lg px-3 py-2 text-sm outline-none"
              style={fieldStyle}
            />
            <button
              onClick={() => void handleSaveCoordinator()}
              disabled={savingCoordinator}
              className="rounded-lg px-3.5 py-2 text-[13px] font-semibold disabled:opacity-50"
              style={{ background: 'var(--cc-sky-deep)', color: '#fff' }}
            >
              {savingCoordinator ? 'Saving…' : 'Save'}
            </button>
            <button
              onClick={() => setEditingCoordinator(false)}
              className="rounded-lg px-2.5 py-2 text-[13px] font-semibold"
              style={{ color: 'var(--cc-ink-soft)' }}
            >
              Cancel
            </button>
          </div>
        ) : (
          <p className="cc-mono mt-1 text-[15px] font-semibold" style={{ color: coordinatorPhone ? 'var(--cc-ink)' : 'var(--cc-ink-soft)' }}>
            {coordinatorPhone || 'Not set. Add a number so Heather can call to book.'}
          </p>
        )}
        {coordinatorBooking && (
          <p className="mt-1 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
            {coordinatorBookingLabel(coordinatorBooking)}
          </p>
        )}
      </div>

      {loading ? (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading appointments">
          <div className="cc-skel h-12 rounded-xl" />
          <div className="cc-skel h-12 rounded-xl" />
        </div>
      ) : (
        <>
          {loadError && (
            <p className="mb-2 text-[13px] font-semibold" style={{ color: 'var(--cc-red)' }}>
              {loadError}
            </p>
          )}

          {upcoming.length ? (
            <div className="flex flex-col">
              {upcoming.map((item, index) => {
                const cancellable = findCancellable(item);
                return (
                  <div
                    key={`${item.date}-${item.label}-${index}`}
                    className="flex items-start justify-between gap-4 border-b py-3 first:pt-0 last:border-0 last:pb-0"
                    style={{ borderColor: 'var(--cc-line)' }}
                  >
                    {/* Three-step hierarchy: what, then when (emphasised), then
                        who/where (muted) — instead of one run of grey meta. */}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                        <span className="break-words text-[15px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>
                          {item.label}
                        </span>
                        <span className="cc-mono inline-flex items-center gap-1.5 whitespace-nowrap text-sm font-semibold" style={{ color: 'var(--cc-sky-deeper)' }}>
                          <Clock size={13} aria-hidden="true" className="relative top-[1px]" />
                          {formatWhen(item.date, timeZone)}
                        </span>
                      </div>
                      {(item.provider || item.location) && (
                        <p className="mt-0.5 break-words text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
                          {[item.provider, item.location].filter(Boolean).join(' · ')}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                      <ConfirmationPill confirmed={item.confirmed} />
                      {cancellable && (
                        <button
                          onClick={() => openEdit(cancellable)}
                          title="Edit appointment"
                          aria-label={`Edit ${item.label}`}
                          className="rounded-lg p-1.5 transition-colors hover:bg-[var(--cc-sky-bg)]"
                        >
                          <Pencil size={14} style={{ color: 'var(--cc-ink-soft)' }} />
                        </button>
                      )}
                      {cancellable && (
                        <button
                          onClick={() => void handleCancel(cancellable)}
                          disabled={cancellingId === cancellable.id}
                          title="Cancel appointment"
                          aria-label={`Cancel ${item.label}`}
                          className="rounded-lg p-1.5 transition-colors hover:bg-[var(--cc-sky-bg)] disabled:opacity-50"
                        >
                          <X size={15} style={{ color: 'var(--cc-ink-soft)' }} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            !formOpen && (
              <p style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>
                No upcoming appointments. Add a home visit or follow-up so Heather can confirm it
                with the patient.
              </p>
            )
          )}

          <AnimatePresence initial={false}>
            {formOpen && (
              <motion.form
                key="add-appointment"
                onSubmit={handleAdd}
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                style={{ overflow: 'hidden' }}
              >
                <div
                  className={`rounded-xl p-4 ${upcoming.length ? 'mt-4' : ''}`}
                  style={{ background: 'var(--cc-sky-bg)', border: '1px solid rgba(167,207,242,0.55)' }}
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Type">
                      <select
                        value={appointmentType}
                        onChange={(e) => setAppointmentType(e.target.value)}
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      >
                        {APPOINTMENT_TYPES.map((t) => (
                          <option key={t.value} value={t.value}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="When (required)">
                      <input
                        type="datetime-local"
                        value={when}
                        onChange={(e) => setWhen(e.target.value)}
                        required
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      />
                    </Field>
                    <Field label="Provider / care manager">
                      <input
                        type="text"
                        value={provider}
                        onChange={(e) => setProvider(e.target.value)}
                        placeholder="e.g. Dr. Daniels"
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      />
                    </Field>
                    <Field label="Location">
                      <input
                        type="text"
                        value={location}
                        onChange={(e) => setLocation(e.target.value)}
                        placeholder="e.g. Patient's home"
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      />
                    </Field>
                  </div>

                  {formError && (
                    <p className="mt-2.5 text-[13px] font-semibold" style={{ color: 'var(--cc-red)' }}>
                      {formError}
                    </p>
                  )}

                  <div className="mt-4 flex justify-end gap-2">
                    <ActionButton
                      variant="ghost"
                      onClick={() => {
                        setFormOpen(false);
                        resetForm();
                      }}
                    >
                      Cancel
                    </ActionButton>
                    <button
                      type="submit"
                      disabled={!when || saving}
                      className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all hover:-translate-y-px hover:shadow-[var(--cc-shadow-md)] active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50"
                      style={{
                        background: 'var(--cc-sky-deep)',
                        color: '#fff',
                        border: '1px solid var(--cc-sky-deep)',
                      }}
                    >
                      {editingId ? (
                        saving ? 'Saving…' : 'Save changes'
                      ) : (
                        <>
                          <Plus size={14} /> {saving ? 'Adding…' : 'Add appointment'}
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </motion.form>
            )}
          </AnimatePresence>

          {loops.some((loop) => loop.state !== 'cancelled') && (
            <div className="mt-4 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
              <p className="cc-eyebrow">Follow-up loop</p>
              <p className="mb-2.5 mt-0.5 text-xs" style={{ color: 'var(--cc-ink-faint)' }}>
                What Heather sent for each appointment, and whether the patient made it.
              </p>
              <div className="flex flex-col gap-2.5">
                {loops
                  .filter((loop) => loop.state !== 'cancelled')
                  .slice(0, 4)
                  .map((loop) => (
                    <AppointmentLoopCard
                      key={loop.id}
                      loop={loop}
                      flat
                      onChanged={(updated) =>
                        setLoops((prev) => prev.map((l) => (l.id === updated.id ? updated : l)))
                      }
                    />
                  ))}
              </div>
            </div>
          )}

          {attendance.length > 0 && (
            <div className="mt-4 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
              <p className="cc-eyebrow mb-2">Attendance the patient reported</p>
              <div className="flex flex-col gap-2">
                {attendance.map((row, index) => {
                  const attended = row.status === 'attended';
                  const reasonText = row.reason ? ATTENDANCE_REASON_LABELS[row.reason] ?? row.reason : null;
                  return (
                    <div
                      key={`${row.recordedAt}-${index}`}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span
                          className="cc-mono inline-flex shrink-0 items-center rounded-full font-bold"
                          style={{
                            color: attended ? 'var(--cc-green)' : 'var(--cc-red)',
                            background: attended ? 'var(--cc-green-bg)' : 'var(--cc-red-bg)',
                            fontSize: 12,
                            letterSpacing: '0.05em',
                            padding: '3px 10px',
                            textTransform: 'uppercase',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {attended ? 'Attended' : 'Did not attend'}
                        </span>
                        {!attended && reasonText && (
                          <span className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            {reasonText}
                          </span>
                        )}
                        {row.detail && (
                          <span className="min-w-0 break-words text-[13px] italic" style={{ color: 'var(--cc-ink-soft)' }}>
                            “{row.detail}”
                          </span>
                        )}
                      </div>
                      <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                        {formatDay(row.recordedAt)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
