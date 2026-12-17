/**
 * Care-Manager Home (CC-13) — the simplified Clinician Dashboard shown to
 * `case_manager` logins (Brock's care managers). Admin logins keep the full
 * CommandCenter home; this page deliberately stays basic per Brock's spec:
 *
 *   - brief patient list (name + status pill + one-line summary)
 *   - selected patient's last-call summary (PatientStatusSummaryPanel)
 *   - open escalation alerts (click → escalation-first AlertActionScreen)
 *   - four actions: call now · schedule follow-up · edit patient info ·
 *     edit meds + appointment approvals
 *
 * SKELETON: composed entirely from existing components; final scope iterates
 * after the D-8 design session with the care managers — don't over-polish.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Phone,
  CalendarClock,
  UserRoundPen,
  Pill,
  Siren,
  Search,
  ChevronRight,
  Pencil,
  Check,
  X,
} from 'lucide-react';
import {
  api,
  fetchMedications,
  type Escalation,
  type Medication,
  type Patient,
  type PatientStatusSummaryResponse,
  type ScheduledAppointment,
} from '../../api';
import { dashboardWS } from '../../lib/dashboard-websocket';
import { ESCALATIONS_CHANGED_EVENT } from '../../lib/escalationRefresh';
import '../../lib/command-center/tokens.css';
import { initials, patientName } from '../../lib/command-center/riskScoring';
import { buildMedicalSummary, deriveDemographics } from '../../lib/command-center/patientData';
import { Avatar, RiskPill, ActionButton, PageHeader, PageShell, Spinner } from './primitives';
import { buildQueue, type QueueRow } from './RiskQueue';
import NextCallScheduler from './NextCallScheduler';
import PatientStatusSummaryPanel from '../PatientStatusSummaryPanel';
import InitiateCallModal from '../InitiateCallModal';
import EditPatientModal from '../patients/EditPatientModal';
import EditMedicationModal from '../patients/EditMedicationModal';

function navigate(path: string) {
  window.history.pushState({}, '', path);
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

/** Warm-accent tone per escalation level (brand rule: no traffic-light colors). */
function levelTone(level: Escalation['level']) {
  if (level === 'emergency' || level === 'urgent') {
    return { fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)', label: level === 'emergency' ? 'Emergency' : 'Urgent' };
  }
  return { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)', label: 'Review' };
}

function lastContactLabel(p: Patient): string {
  if (!p.lastContactAt) return 'No contact yet';
  const d = Math.floor((Date.now() - new Date(p.lastContactAt).getTime()) / 86400000);
  if (d <= 0) return 'Contacted today';
  if (d === 1) return 'Contacted yesterday';
  return `${d}d since contact`;
}

function fmtWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return (
    d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
    ' · ' +
    d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  );
}

export default function CareManagerHomePage() {
  const [patients, setPatients] = useState<Patient[]>([]);
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [query, setQuery] = useState('');

  // Selected-patient data
  const [fullPatient, setFullPatient] = useState<Patient | null>(null);
  const [statusSummary, setStatusSummary] = useState<PatientStatusSummaryResponse | null>(null);
  const [meds, setMeds] = useState<Medication[]>([]);
  const [appointments, setAppointments] = useState<ScheduledAppointment[]>([]);

  // Action state
  const [showCall, setShowCall] = useState(false);
  const [showScheduler, setShowScheduler] = useState(false);
  const [showMeds, setShowMeds] = useState(false);
  const [showEditPatient, setShowEditPatient] = useState(false);
  const [editingMed, setEditingMed] = useState<Medication | null>(null);
  const [apptBusy, setApptBusy] = useState<string | null>(null);

  const fetchData = () =>
    Promise.all([api.getPatients(), api.getEscalations({ status: 'unreviewed' })]);

  useEffect(() => {
    let active = true;
    fetchData()
      .then(([p, e]) => {
        if (!active) return;
        setPatients(p);
        setEscalations(e);
      })
      .catch((err) => console.error('Care-manager home load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, []);

  // Keep the alert list fresh (same channels CommandCenter listens to).
  useEffect(() => {
    dashboardWS.connect().catch(() => {
      // polling fallback inside dashboardWS
    });
    const refresh = () => {
      fetchData()
        .then(([p, e]) => {
          setPatients(p);
          setEscalations(e);
        })
        .catch((err) => console.error('Care-manager home refresh failed', err));
    };
    const offCreated = dashboardWS.on('escalation:created', refresh);
    window.addEventListener(ESCALATIONS_CHANGED_EVENT, refresh);
    return () => {
      offCreated();
      window.removeEventListener(ESCALATIONS_CHANGED_EVENT, refresh);
    };
  }, []);

  const allRows = useMemo(() => buildQueue(patients, escalations), [patients, escalations]);

  const rows = useMemo(() => {
    if (!query.trim()) return allRows;
    const q = query.toLowerCase();
    return allRows.filter((r) =>
      `${r.patient.firstName ?? ''} ${r.patient.lastName ?? ''} ${r.patient.phone ?? ''}`
        .toLowerCase()
        .includes(q),
    );
  }, [allRows, query]);

  useEffect(() => {
    if (!selectedId && allRows.length) setSelectedId(allRows[0].patient.id);
  }, [allRows, selectedId]);

  const selectedRow: QueueRow | null = useMemo(
    () => allRows.find((r) => r.patient.id === selectedId) ?? null,
    [allRows, selectedId],
  );

  const loadSelectedDetails = (patientId: string) => {
    api
      .getPatient(patientId)
      .then((d) => setFullPatient(d?.patient ?? null))
      .catch(() => setFullPatient(null));
    api
      .getPatientStatusSummary(patientId)
      .then(setStatusSummary)
      .catch(() => setStatusSummary(null));
    fetchMedications(patientId)
      .then((r) => setMeds(r.medications || []))
      .catch(() => setMeds([]));
    api
      .getPatientScheduledAppointments(patientId)
      .then((r) => setAppointments(r.appointments || []))
      .catch(() => setAppointments([]));
  };

  useEffect(() => {
    if (!selectedId) return;
    setFullPatient(null);
    setStatusSummary(null);
    setMeds([]);
    setAppointments([]);
    setShowScheduler(false);
    setShowMeds(false);
    loadSelectedDetails(selectedId);
  }, [selectedId]);

  const openAlerts = useMemo(
    () =>
      [...escalations].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      ),
    [escalations],
  );

  const nameFor = (patientId: string): string => {
    const p = patients.find((x) => x.id === patientId);
    return p ? patientName(p) : 'Patient';
  };

  const pendingAppointments = appointments.filter((a) => a.status === 'pending_approval');

  const handleApproveAppt = async (appt: ScheduledAppointment) => {
    if (apptBusy) return;
    setApptBusy(appt.id);
    try {
      const confirmedDate = appt.suggestedDate || new Date().toISOString().slice(0, 10);
      await api.approveScheduledAppointment(appt.id, confirmedDate);
      if (selectedId) loadSelectedDetails(selectedId);
    } catch (err) {
      console.error('Approve appointment failed', err);
      window.alert('Could not approve this appointment.');
    } finally {
      setApptBusy(null);
    }
  };

  const handleRejectAppt = async (appt: ScheduledAppointment) => {
    if (apptBusy) return;
    const reason = window.prompt('Reason for rejecting this appointment?', 'Not needed');
    if (reason === null) return;
    setApptBusy(appt.id);
    try {
      await api.rejectScheduledAppointment(appt.id, reason || 'Not needed');
      if (selectedId) loadSelectedDetails(selectedId);
    } catch (err) {
      console.error('Reject appointment failed', err);
      window.alert('Could not reject this appointment.');
    } finally {
      setApptBusy(null);
    }
  };

  const selPatient = fullPatient ?? selectedRow?.patient ?? null;
  const demographics = selPatient ? deriveDemographics(selPatient) : null;
  const fallbackSummary = selPatient
    ? buildMedicalSummary(selPatient)
        .map((s) => `${s.label}: ${s.text}`)
        .join('\n') || 'No medical summary available yet.'
    : 'No medical summary available yet.';

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader eyebrow="Care Team · Clinician Dashboard" title={`${greeting()}.`} />

        {/* Escalation alerts — first thing on the page. Click → AlertActionScreen. */}
        <section className="cc-card mb-6 p-5">
          <div className="mb-3 flex items-center gap-2">
            <span
              className="flex h-7 w-7 items-center justify-center rounded-lg"
              style={{ background: 'var(--cc-red-bg)', color: 'var(--cc-red)' }}
            >
              <Siren size={15} />
            </span>
            <h2 className="cc-display" style={{ fontSize: 18, fontWeight: 600 }}>
              Escalation alerts
            </h2>
            <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              {openAlerts.length} open
            </span>
          </div>
          {loading ? (
            <Spinner />
          ) : openAlerts.length === 0 ? (
            <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
              No open alerts. Heather will page here when a patient needs review.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {openAlerts.slice(0, 6).map((esc) => {
                const tone = levelTone(esc.level);
                return (
                  <button
                    key={esc.id}
                    type="button"
                    onClick={() => navigate(`/clinician-dashboard/alert/${esc.id}`)}
                    className="flex min-h-[56px] items-center gap-3 rounded-xl border px-4 py-3 text-left transition hover:bg-[var(--cc-sky-bg)]"
                    style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}
                  >
                    <span
                      className="shrink-0 rounded-full px-3 py-1 text-xs font-semibold"
                      style={{ background: tone.bg, color: tone.fg }}
                    >
                      {tone.label}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                        {nameFor(esc.patientId)}
                      </span>
                      <span className="block truncate text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                        {esc.reason}
                      </span>
                    </span>
                    <span className="cc-mono shrink-0 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                      {fmtWhen(esc.createdAt)}
                    </span>
                    <ChevronRight size={16} aria-hidden style={{ color: 'var(--cc-ink-faint)', flexShrink: 0 }} />
                  </button>
                );
              })}
              {openAlerts.length > 6 && (
                <button
                  type="button"
                  onClick={() => navigate('/escalations')}
                  className="self-start text-sm font-semibold"
                  style={{ color: 'var(--cc-sky-deep)', background: 'none', border: 'none', cursor: 'pointer' }}
                >
                  View all {openAlerts.length} alerts
                </button>
              )}
            </div>
          )}
        </section>

        {loading ? (
          <Spinner />
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
            {/* Patient list — brief summary + status pill, single Sky outline on selection */}
            <section className="cc-card min-w-0 self-start p-4">
              <label
                className="mb-3 flex h-10 items-center gap-2 rounded-xl border px-3 transition focus-within:border-[var(--cc-sky-deep)] focus-within:shadow-[0_0_0_3px_rgba(167,207,242,0.45)]"
                style={{ borderColor: 'var(--cc-line-strong)', background: 'var(--cc-card)' }}
              >
                <Search size={16} aria-hidden style={{ color: 'var(--cc-ink-soft)', flexShrink: 0 }} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search your patients"
                  aria-label="Search your patients"
                  className="w-full min-w-0 border-0 bg-transparent text-sm shadow-none outline-none focus:shadow-none"
                  style={{ color: 'var(--cc-ink)' }}
                />
              </label>
              <div className="cc-scroll flex flex-col gap-1" style={{ maxHeight: 560, overflowY: 'auto' }}>
                {rows.length === 0 && (
                  <div className="cc-empty" style={{ padding: '32px 16px' }}>
                    <Search size={22} aria-hidden />
                    <span>No patients match.</span>
                  </div>
                )}
                {rows.map((r) => {
                  const selected = r.patient.id === selectedId;
                  return (
                    <button
                      key={r.patient.id}
                      type="button"
                      onClick={() => setSelectedId(r.patient.id)}
                      aria-pressed={selected}
                      className={`flex min-h-[56px] items-center gap-3 rounded-xl px-3 py-2 text-left transition${selected ? '' : ' hover:bg-[var(--cc-sky-bg)]'}`}
                      style={{
                        border: selected ? '1.5px solid var(--cc-sky)' : '1.5px solid transparent',
                        background: selected ? 'var(--cc-sky-bg)' : undefined,
                      }}
                    >
                      <Avatar text={initials(r.patient)} tier={r.risk.tier} size={38} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                          {patientName(r.patient)}
                        </span>
                        <span className="block truncate text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                          {lastContactLabel(r.patient)}
                        </span>
                      </span>
                      <RiskPill tier={r.risk.tier} small />
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Selected patient — brief summary, four actions, last-call summary */}
            <section className="flex min-w-0 flex-col gap-4">
              {!selectedRow ? (
                <div className="cc-card cc-empty">
                  <UserRoundPen size={24} aria-hidden />
                  <span>Select a patient to see their summary.</span>
                </div>
              ) : (
                <>
                  {/* Brief patient summary */}
                  <div className="cc-card p-5">
                    <div className="flex items-start gap-4">
                      <Avatar text={initials(selectedRow.patient)} tier={selectedRow.risk.tier} size={56} />
                      <div className="min-w-0 flex-1">
                        <h3 className="cc-display truncate" style={{ fontSize: 22, fontWeight: 600 }}>
                          {patientName(selectedRow.patient)}
                        </h3>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <RiskPill tier={selectedRow.risk.tier} score={selectedRow.risk.score} />
                          <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                            {demographics && typeof demographics.age === 'number' ? `${demographics.age}y` : 'Not recorded'}
                            {demographics?.dob ? ` · DOB ${demographics.dob}` : ''}
                            {demographics?.gender ? ` · ${demographics.gender}` : ''}
                            {selectedRow.patient.phone ? ` · ${selectedRow.patient.phone}` : ''}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* The four care-manager actions */}
                    <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <ActionButton variant="primary" onClick={() => setShowCall(true)} full>
                        <Phone size={15} /> Call now
                      </ActionButton>
                      <ActionButton variant="ghost" onClick={() => setShowScheduler((v) => !v)} full>
                        <CalendarClock size={15} /> Follow-up
                      </ActionButton>
                      <ActionButton variant="ghost" onClick={() => setShowEditPatient(true)} full>
                        <UserRoundPen size={15} /> Edit info
                      </ActionButton>
                      <ActionButton variant="ghost" onClick={() => setShowMeds((v) => !v)} full>
                        <Pill size={15} /> Meds & appts
                      </ActionButton>
                    </div>
                  </div>

                  {/* Schedule follow-up */}
                  {showScheduler && <NextCallScheduler patientId={selectedRow.patient.id} />}

                  {/* Meds + appointment approvals */}
                  {showMeds && (
                    <div className="cc-card p-5">
                      <h4 className="cc-display mb-3" style={{ fontSize: 16, fontWeight: 600 }}>
                        Medications
                      </h4>
                      {meds.length === 0 ? (
                        <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                          No medications on file.
                        </p>
                      ) : (
                        <div className="flex flex-col gap-2">
                          {meds.map((m) => (
                            <div
                              key={m.id}
                              className="flex min-h-[56px] items-center justify-between gap-3 rounded-xl border px-4 py-2"
                              style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}
                            >
                              <div className="min-w-0">
                                <p className="truncate text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                                  {m.medicationName}
                                </p>
                                <p className="truncate text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                                  {[m.dosage, m.frequency].filter(Boolean).join(' · ') || 'No dosage recorded'}
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={() => setEditingMed(m)}
                                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition hover:bg-[var(--cc-sky-bg)]"
                                aria-label={`Edit ${m.medicationName}`}
                              >
                                <Pencil size={16} style={{ color: 'var(--cc-ink-soft)' }} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      <h4 className="cc-display mb-3 mt-5" style={{ fontSize: 16, fontWeight: 600 }}>
                        Appointments awaiting approval
                      </h4>
                      {pendingAppointments.length === 0 ? (
                        <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                          Nothing waiting for approval.
                        </p>
                      ) : (
                        <div className="flex flex-col gap-2">
                          {pendingAppointments.map((a) => (
                            <div
                              key={a.id}
                              className="flex min-h-[56px] items-center justify-between gap-3 rounded-xl border px-4 py-2"
                              style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}
                            >
                              <div className="min-w-0">
                                <p className="truncate text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                                  {a.appointmentType}
                                  {a.suggestedDate ? ` · ${a.suggestedDate}` : ''}
                                </p>
                                <p className="truncate text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                                  {a.reason || 'No reason recorded'}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                <button
                                  type="button"
                                  disabled={apptBusy === a.id}
                                  onClick={() => handleApproveAppt(a)}
                                  className="flex h-10 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold transition disabled:opacity-50"
                                  style={{ background: 'var(--cc-green-bg)', color: '#2f6a53' }}
                                >
                                  <Check size={15} /> Approve
                                </button>
                                <button
                                  type="button"
                                  disabled={apptBusy === a.id}
                                  onClick={() => handleRejectAppt(a)}
                                  className="flex h-10 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold transition disabled:opacity-50"
                                  style={{ background: 'var(--cc-red-bg)', color: '#a83f2c' }}
                                >
                                  <X size={15} /> Reject
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Last-call summary */}
                  <PatientStatusSummaryPanel
                    response={statusSummary}
                    fallbackSummary={fallbackSummary}
                    onOpenCitation={() =>
                      navigate(`/clinician-dashboard/patient/${selectedRow.patient.id}`)
                    }
                  />
                </>
              )}
            </section>
          </div>
        )}
      </PageShell>

      {/* Modals */}
      {showCall && selPatient && (
        <InitiateCallModal
          patient={selPatient}
          onClose={() => setShowCall(false)}
          onInitiate={() => setShowCall(false)}
        />
      )}
      {showEditPatient && selPatient && (
        <EditPatientModal
          patient={selPatient}
          onClose={() => setShowEditPatient(false)}
          onSaved={(updated) => {
            setShowEditPatient(false);
            setFullPatient(updated);
            setPatients((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
          }}
        />
      )}
      {editingMed && selectedRow && (
        <EditMedicationModal
          medication={editingMed}
          onClose={() => setEditingMed(null)}
          onSaved={() => {
            setEditingMed(null);
            fetchMedications(selectedRow.patient.id)
              .then((r) => setMeds(r.medications || []))
              .catch(() => undefined);
          }}
        />
      )}
    </div>
  );
}
