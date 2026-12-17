/**
 * Billing simulation — HF archetype, discharge to navigation.
 *
 * A designated care-team section that walks ONE fictional heart-failure patient
 * from hospital discharge, through the 30-day TCM window, into monthly
 * navigation — showing what happened, the documentation the product generated,
 * and the billable codes each period supports (and, just as deliberately, the
 * ones it does not). Route: /clinician-dashboard/billing-simulation.
 * Data: GET /api/billing-simulation/hf_discharge_navigation — a pure,
 * deterministic run over fictional data (apps/api/src/lib/billing-simulation.ts).
 *
 * Brand rules: signature backdrop + BrandWaves (from the app shell), Poppins,
 * warm status accents, pill badges for status, a single neutral Sky outline for
 * selection, no colored left strokes. Everything is SIMULATION + SHADOW: the
 * page says so at the top, on every document, and in the caveats.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarX,
  Check,
  ChevronDown,
  CircleAlert,
  ClipboardCheck,
  ClipboardCopy,
  FileText,
  FileX,
  FlaskConical,
  HeartPulse,
  Receipt,
  Timer,
} from 'lucide-react';
import { apiFetch } from '../../api';
import '../../lib/command-center/tokens.css';
import { Avatar, KpiCard, KpiSkeleton, PageHeader, PageShell } from './primitives';

const ARCHETYPE_ID = 'hf_discharge_navigation';

type RequirementStatus = 'met' | 'not_met' | 'needs_attestation';
type Readiness = 'ready' | 'ready_pending_attestation' | 'not_ready' | 'not_applicable';
type ClaimFamily = 'tcm' | 'ccm' | 'rpm' | 'pin';
type Actor = 'hospital' | 'system' | 'heather' | 'navigator' | 'practitioner';

interface Requirement {
  key: string;
  label: string;
  status: RequirementStatus;
  evidence: string;
}

interface ClaimLine {
  code: string;
  family: ClaimFamily;
  descriptor: string;
  readiness: Readiness;
  units: number;
  estShadowDollars: number;
  inPathway: boolean;
  pathwayDollars: number;
  exclusionReason: string | null;
  requirements: Requirement[];
}

interface Period {
  id: string;
  kind: 'tcm_episode' | 'calendar_month';
  label: string;
  sublabel: string;
  start: string;
  end: string;
  heatherMinutes: number;
  heatherContacts: number;
  staffMinutes: number;
  staffMinutesForPin: number;
  weightReadingDays: number;
  claimLines: ClaimLine[];
  pathwayDollars: number;
  warnings: string[];
}

interface TimelineEvent {
  id: string;
  date: string;
  dayOffset: number;
  actor: Actor;
  title: string;
  detail: string;
  heatherMinutes?: number;
  staffMinutes?: number;
  escalation?: { level: string; reason: string };
}

interface GeneratedDocument {
  id: string;
  title: string;
  date: string;
  periodId: string;
  supportsCodes: string[];
  body: string;
}

interface Simulation {
  archetype: {
    label: string;
    patient: { displayName: string; initials: string; age: number; sex: string; mrn: string; payer: string; livingSituation: string };
    admission: { reason: string; lengthOfStayNights: number; disposition: string };
    principalCondition: { label: string; icd10: string };
    chronicConditions: Array<{ label: string; icd10: string }>;
    dischargeMedications: Array<{ name: string }>;
  };
  dischargeDate: string;
  asOfDate: string;
  timeline: TimelineEvent[];
  periods: Period[];
  documents: GeneratedDocument[];
  summary: {
    pathwayDollars: number;
    pathwayCodes: Array<{ code: string; family: ClaimFamily; units: number; dollars: number }>;
    heatherMinutes: number;
    heatherCalls: number;
    staffMinutes: number;
    escalations: number;
    documentsGenerated: number;
    openAttestations: number;
    gaps: string[];
  };
  caveats: string[];
}

const FAMILY_LABEL: Record<ClaimFamily, string> = {
  tcm: 'Transitional care',
  ccm: 'Chronic care management',
  rpm: 'Remote monitoring',
  pin: 'Principal illness navigation',
};

const ACTOR_STYLE: Record<Actor, { label: string; color: string; background: string }> = {
  heather: { label: 'Heather', color: 'var(--cc-lavender-deep)', background: '#EEEEF7' },
  navigator: { label: 'RN navigator', color: 'var(--cc-sky-deep)', background: 'var(--cc-elevated)' },
  practitioner: { label: 'Practitioner', color: 'var(--cc-green)', background: 'var(--cc-green-bg)' },
  hospital: { label: 'Hospital', color: 'var(--cc-ink-soft)', background: 'var(--cc-paper-2)' },
  system: { label: 'MedComm', color: 'var(--cc-ink-soft)', background: 'var(--cc-paper-2)' },
};

function formatDate(key: string, withYear = false): string {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
  });
}

/** Section heading: 20/600 title with a quiet right-hand note that wraps under it on narrow widths. */
function SectionHead({ children, sub }: { children: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 className="cc-display" style={{ fontSize: 20, fontWeight: 600, color: 'var(--cc-ink)' }}>{children}</h2>
      {sub && <span className="cc-mono" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>{sub}</span>}
    </div>
  );
}

function Pill({ children, color, background }: { children: React.ReactNode; color: string; background: string }) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '3px 10px',
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 600,
        lineHeight: 1.5,
        whiteSpace: 'nowrap',
        color,
        background,
      }}
    >
      {children}
    </span>
  );
}

function ReadinessPill({ line }: { line: ClaimLine }) {
  if (line.exclusionReason) return <Pill color="var(--cc-ink-soft)" background="var(--cc-paper-2)">Reference only</Pill>;
  if (line.readiness === 'ready') return <Pill color="var(--cc-green)" background="var(--cc-green-bg)">Supported</Pill>;
  if (line.readiness === 'ready_pending_attestation') {
    return <Pill color="var(--cc-green)" background="var(--cc-green-bg)">Supported · attestation pending</Pill>;
  }
  if (line.readiness === 'not_applicable') return <Pill color="var(--cc-ink-soft)" background="var(--cc-paper-2)">Not applicable</Pill>;
  return <Pill color="var(--cc-red)" background="var(--cc-red-bg)">Not ready</Pill>;
}

function RequirementPill({ status }: { status: RequirementStatus }) {
  if (status === 'met') return <Pill color="var(--cc-green)" background="var(--cc-green-bg)">Met</Pill>;
  if (status === 'needs_attestation') return <Pill color="var(--cc-amber)" background="var(--cc-amber-bg)">Needs attestation</Pill>;
  return <Pill color="var(--cc-red)" background="var(--cc-red-bg)">Not met</Pill>;
}

function ClaimLineRow({ line }: { line: ClaimLine }) {
  const [open, setOpen] = useState(false);
  const dimmed = !line.inPathway;
  return (
    <div style={{ borderTop: '1px solid var(--cc-line)' }}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-6 py-4 text-left transition-colors hover:bg-[var(--cc-sky-bg)]"
        style={{ background: open ? '#f7f8fa' : undefined, cursor: 'pointer', minHeight: 64 }}
      >
        <span className="cc-mono shrink-0" style={{ fontSize: 16, fontWeight: 700, color: dimmed ? 'var(--cc-ink-soft)' : 'var(--cc-ink)', minWidth: 84 }}>
          {line.code}
          {line.units > 1 && <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 600 }}> ×{line.units}</span>}
        </span>
        <span className="min-w-0" style={{ flex: '1 1 280px' }}>
          <span className="block" style={{ color: 'var(--cc-ink-soft)', fontSize: 12, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase' }}>
            {FAMILY_LABEL[line.family]}
          </span>
          <span className="block" style={{ fontSize: 14, lineHeight: 1.5, color: dimmed ? 'var(--cc-ink-soft)' : 'var(--cc-ink)' }}>
            {line.descriptor}
          </span>
        </span>
        <ReadinessPill line={line} />
        <span className="cc-mono shrink-0" style={{ fontSize: 16, fontWeight: 700, minWidth: 56, textAlign: 'right', color: line.inPathway ? 'var(--cc-sky-deep)' : 'var(--cc-ink-faint)' }}>
          {line.inPathway ? `$${line.pathwayDollars}` : 'n/a'}
        </span>
        <ChevronDown size={18} className="shrink-0" aria-hidden style={{ color: 'var(--cc-ink-soft)', transform: open ? 'rotate(180deg)' : undefined, transition: 'transform 0.2s' }} />
      </button>
      {open && (
        <div className="px-6 pb-5 pt-1" style={{ background: '#f7f8fa' }}>
          {line.exclusionReason && (
            <p className="cc-banner cc-banner--info mb-4" style={{ fontSize: 13 }}>
              <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
              <span className="min-w-0">{line.exclusionReason}</span>
            </p>
          )}
          <ul className="flex flex-col overflow-hidden rounded-xl bg-white" style={{ border: '1px solid var(--cc-line)' }}>
            {line.requirements.map((req, index) => (
              <li
                key={req.key}
                className="flex flex-wrap items-start gap-x-4 gap-y-1.5 px-4 py-3"
                style={{ borderTop: index === 0 ? 'none' : '1px solid var(--cc-line)' }}
              >
                <span className="shrink-0" style={{ minWidth: 140 }}><RequirementPill status={req.status} /></span>
                <span className="min-w-0" style={{ flex: '1 1 280px' }}>
                  <span className="block" style={{ fontSize: 14, fontWeight: 600, color: 'var(--cc-ink)' }}>{req.label}</span>
                  <span className="block" style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--cc-ink-soft)' }}>{req.evidence}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export default function BillingSimulation() {
  const [simulation, setSimulation] = useState<Simulation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [periodId, setPeriodId] = useState<string>('tcm');
  const [documentId, setDocumentId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      setSimulation(await apiFetch<Simulation>(`/api/billing-simulation/${ARCHETYPE_ID}`));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the billing simulation');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const period = useMemo(
    () => simulation?.periods.find((p) => p.id === periodId) ?? simulation?.periods[0] ?? null,
    [simulation, periodId]
  );
  const periodEvents = useMemo(
    () => (simulation && period ? simulation.timeline.filter((e) => e.date >= period.start && e.date <= period.end) : []),
    [simulation, period]
  );
  const periodDocuments = useMemo(
    () => (simulation && period ? simulation.documents.filter((d) => d.periodId === period.id) : []),
    [simulation, period]
  );
  const activeDocument = periodDocuments.find((d) => d.id === documentId) ?? periodDocuments[0] ?? null;

  const copyDocument = async () => {
    if (!activeDocument) return;
    try {
      await navigator.clipboard.writeText(activeDocument.body);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy to the clipboard');
    }
  };

  const summary = simulation?.summary;
  const pathwayUnits = summary?.pathwayCodes.reduce((total, c) => total + c.units, 0) ?? 0;

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          eyebrow="Billing simulation · Heart failure archetype"
          title={
            <>
              Discharge to navigation
              {simulation && (
                <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500 }}>
                  {' '}· {formatDate(simulation.dischargeDate)} – {formatDate(simulation.asOfDate, true)}
                </span>
              )}
            </>
          }
          actions={
            <span
              className="inline-flex items-center gap-2 rounded-full px-3.5 py-2"
              style={{ fontSize: 13, fontWeight: 600, color: '#774f2f', background: 'var(--cc-amber-bg)', border: '1px solid #e5bf92' }}
            >
              <FlaskConical size={15} aria-hidden /> Simulation: fictional patient, shadow figures
            </span>
          }
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {!simulation || !summary || !period ? (
          !error && (
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => <KpiSkeleton key={i} />)}
            </div>
          )
        ) : (
          <>
            {/* Archetype + headline numbers */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.15fr_2fr]">
              <div className="cc-card p-6">
                <div className="flex items-center gap-3">
                  <Avatar text={simulation.archetype.patient.initials} size={48} />
                  <div className="min-w-0">
                    <div className="truncate" style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-ink)' }}>{simulation.archetype.patient.displayName}</div>
                    <div style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                      {simulation.archetype.patient.age} · {simulation.archetype.patient.sex} · {simulation.archetype.patient.payer} · {simulation.archetype.patient.mrn}
                    </div>
                  </div>
                </div>
                <p className="mt-4" style={{ fontSize: 15, fontWeight: 500, lineHeight: 1.5, color: 'var(--cc-ink)' }}>
                  {simulation.archetype.principalCondition.label}{' '}
                  <span className="cc-mono" style={{ color: 'var(--cc-ink-soft)', fontWeight: 400 }}>({simulation.archetype.principalCondition.icd10})</span>
                </p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {simulation.archetype.chronicConditions.map((c) => (
                    <Pill key={c.icd10} color="var(--cc-ink-soft)" background="var(--cc-paper-2)">{c.label}</Pill>
                  ))}
                </div>
                <p className="mt-4 border-t pt-4" style={{ fontSize: 13.5, lineHeight: 1.6, color: 'var(--cc-ink-soft)', borderColor: 'var(--cc-line)' }}>
                  {simulation.archetype.admission.reason}, {simulation.archetype.admission.lengthOfStayNights} nights. Discharged{' '}
                  {formatDate(simulation.dischargeDate, true)} , {simulation.archetype.admission.disposition.toLowerCase()}, on{' '}
                  {simulation.archetype.dischargeMedications.length} medication lines. {simulation.archetype.patient.livingSituation}.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2" style={{ gridAutoRows: '1fr' }}>
                <KpiCard eyebrow="Claim pathway" value={`$${summary.pathwayDollars}`} label={`shadow estimate · ${summary.openAttestations} attestations still open`} accent="var(--cc-sky-deep)" icon={<Receipt size={16} />} />
                <KpiCard eyebrow="Codes supported" value={summary.pathwayCodes.length} label={`${pathwayUnits} units: ${summary.pathwayCodes.map((c) => c.code).join(', ')}`} accent="var(--cc-green)" icon={<HeartPulse size={16} />} delay={0.05} />
                <KpiCard eyebrow="Documents generated" value={summary.documentsGenerated} label="ready to paste, every one a draft" accent="var(--cc-lavender-deep)" icon={<FileText size={16} />} delay={0.1} />
                <KpiCard eyebrow="Time behind the codes" value={`${summary.staffMinutes} min`} label={`navigator · plus ${summary.heatherMinutes} min across ${summary.heatherCalls} Heather calls`} accent="var(--cc-ink-soft)" icon={<Timer size={16} />} delay={0.15} />
              </div>
            </div>

            {/* Journey — period selector */}
            <div className="mt-10">
              <SectionHead sub="Select a period">The journey</SectionHead>
              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4" style={{ gridAutoRows: '1fr' }}>
                {simulation.periods.map((p, index) => {
                  const selected = p.id === period.id;
                  const inPathway = p.claimLines.filter((l) => l.inPathway);
                  const notReadyPin = p.claimLines.find((l) => l.code === 'G0023' && l.readiness === 'not_ready');
                  const isLast = index === simulation.periods.length - 1;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => { setPeriodId(p.id); setDocumentId(null); }}
                      aria-pressed={selected}
                      className="cc-card relative flex h-full flex-col p-5 text-left transition-shadow hover:shadow-[var(--cc-shadow-md)]"
                      style={{
                        cursor: 'pointer',
                        borderColor: selected ? 'var(--cc-sky)' : undefined,
                        boxShadow: selected ? '0 0 0 2px var(--cc-sky), var(--cc-shadow-sm)' : undefined,
                        background: selected ? 'linear-gradient(180deg, var(--cc-sky-bg), #fff 56%)' : undefined,
                      }}
                    >
                      {/* step rail: numbered node + connector to the next step */}
                      <div className="mb-3 flex items-center gap-3">
                        <span
                          aria-hidden
                          className="cc-mono inline-flex shrink-0 items-center justify-center rounded-full"
                          style={{
                            width: 30,
                            height: 30,
                            fontSize: 14,
                            fontWeight: 700,
                            color: selected ? '#fff' : 'var(--cc-sky-deep)',
                            background: selected ? 'var(--cc-sky-deep)' : 'var(--cc-sky-bg)',
                          }}
                        >
                          {index + 1}
                        </span>
                        <span className="cc-eyebrow" style={{ color: selected ? 'var(--cc-sky-deep)' : undefined }}>Step {index + 1}</span>
                        {!isLast && (
                          <span aria-hidden className="hidden h-0.5 flex-1 rounded-full xl:block" style={{ background: 'var(--cc-line-strong)', marginRight: -37 }} />
                        )}
                      </div>
                      <div style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-ink)' }}>{p.label}</div>
                      <div className="mt-1" style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--cc-ink-soft)' }}>{p.sublabel}</div>
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {inPathway.length === 0 && <Pill color="var(--cc-ink-soft)" background="var(--cc-paper-2)">No codes supported</Pill>}
                        {inPathway.map((l) => (
                          <Pill key={l.code} color="var(--cc-green)" background="var(--cc-green-bg)">
                            {l.code}{l.units > 1 ? ` ×${l.units}` : ''}
                          </Pill>
                        ))}
                        {notReadyPin && <Pill color="var(--cc-red)" background="var(--cc-red-bg)">G0023 not ready</Pill>}
                      </div>
                      <div className="mt-auto flex items-baseline justify-between gap-2 pt-4">
                        <span className="cc-mono leading-none" style={{ fontSize: 24, fontWeight: 700, color: 'var(--cc-sky-deep)' }}>${p.pathwayDollars}</span>
                        {selected && (
                          <span className="inline-flex items-center gap-1" style={{ fontSize: 12, fontWeight: 600, color: 'var(--cc-sky-deep)' }}>
                            <Check size={14} aria-hidden /> Showing below
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Codes for the selected period */}
            <div className="mt-10">
              <SectionHead
                sub={<>Heather {period.heatherMinutes} min · navigator {period.staffMinutes} min · {period.weightReadingDays} weight days</>}
              >
                Billable codes · {period.label}
              </SectionHead>
              <div className="cc-card mt-4 overflow-hidden">
                <div className="px-6 py-4" style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--cc-ink-soft)' }}>
                  Open a code to see each requirement, the recorded evidence behind it, and what a person still has to attest.
                </div>
                {period.claimLines.map((line) => <ClaimLineRow key={`${period.id}-${line.code}`} line={line} />)}
              </div>
              {period.warnings.length > 0 && (
                <ul className="mt-4 flex flex-col gap-2">
                  {period.warnings.map((warning) => (
                    <li key={warning} className="cc-banner cc-banner--warn">
                      <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
                      <span className="min-w-0">{warning}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* What happened + generated documentation */}
            <div className="mt-10 grid grid-cols-1 items-start gap-6 lg:grid-cols-[1fr_1.25fr]">
              <div>
                <SectionHead sub={`${periodEvents.length} event${periodEvents.length === 1 ? '' : 's'}`}>What happened</SectionHead>
                <ol className="cc-card mt-4 flex flex-col px-6 py-3">
                  {periodEvents.length === 0 && (
                    <li className="cc-empty">
                      <CalendarX size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
                      <strong>No events in this period.</strong>
                    </li>
                  )}
                  {periodEvents.map((event, index) => {
                    const actor = ACTOR_STYLE[event.actor];
                    return (
                      <li key={event.id} className="flex gap-4 py-4" style={{ borderTop: index === 0 ? 'none' : '1px solid var(--cc-line)' }}>
                        <div className="cc-mono shrink-0" style={{ width: 60, paddingTop: 2 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--cc-ink)' }}>{formatDate(event.date)}</div>
                          <div style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>day {event.dayOffset}</div>
                        </div>
                        <div className="min-w-0" style={{ flex: 1 }}>
                          <div className="flex flex-wrap items-center gap-2">
                            <Pill color={actor.color} background={actor.background}>{actor.label}</Pill>
                            {event.heatherMinutes !== undefined && <span className="cc-mono" style={{ fontSize: 12.5, color: 'var(--cc-ink-soft)' }}>{event.heatherMinutes} min call</span>}
                            {event.staffMinutes !== undefined && <span className="cc-mono" style={{ fontSize: 12.5, color: 'var(--cc-ink-soft)' }}>{event.staffMinutes} min documented</span>}
                            {event.escalation && (
                              <Pill color="var(--cc-amber)" background="var(--cc-amber-bg)">
                                <AlertTriangle size={12} aria-hidden /> Alert raised
                              </Pill>
                            )}
                          </div>
                          <div className="mt-1.5" style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--cc-ink)' }}>{event.title}</div>
                          <div className="mt-0.5" style={{ fontSize: 13.5, lineHeight: 1.55, color: 'var(--cc-ink-soft)' }}>{event.detail}</div>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </div>

              <div className="lg:sticky lg:top-6">
                <SectionHead sub={`${periodDocuments.length} draft${periodDocuments.length === 1 ? '' : 's'}`}>Generated documentation</SectionHead>
                <div className="cc-card mt-4 p-6">
                  {periodDocuments.length === 0 ? (
                    <div className="cc-empty">
                      <FileX size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
                      <strong>No documents for this period.</strong>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-2">
                        {periodDocuments.map((doc) => {
                          const selected = doc.id === activeDocument?.id;
                          return (
                            <button
                              key={doc.id}
                              type="button"
                              onClick={() => setDocumentId(doc.id)}
                              aria-pressed={selected}
                              className="cc-chip"
                            >
                              {doc.title}
                            </button>
                          );
                        })}
                      </div>
                      {activeDocument && (
                        <>
                          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
                            <div className="min-w-0" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                              Written {formatDate(activeDocument.date, true)} · supports {activeDocument.supportsCodes.join(', ')}
                            </div>
                            <button
                              type="button"
                              onClick={() => void copyDocument()}
                              className="cc-btn cc-btn--sm"
                              style={{
                                minHeight: 36,
                                ...(copied ? { color: '#3d705b', background: 'var(--cc-green-bg)', borderColor: '#cbe1d5' } : {}),
                              }}
                            >
                              {copied ? <><ClipboardCheck size={15} aria-hidden /> Copied</> : <><ClipboardCopy size={15} aria-hidden /> Copy note</>}
                            </button>
                          </div>
                          <pre
                            className="cc-scroll mt-3 rounded-xl p-5"
                            style={{
                              fontFamily: 'var(--cc-body)',
                              fontSize: 13.5,
                              lineHeight: 1.65,
                              whiteSpace: 'pre-wrap',
                              overflowWrap: 'anywhere',
                              maxHeight: 560,
                              overflowY: 'auto',
                              color: 'var(--cc-ink)',
                              background: 'var(--cc-paper)',
                              border: '1px solid var(--cc-line)',
                            }}
                          >
                            {activeDocument.body}
                          </pre>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Gaps + caveats */}
            <div className="mt-10 grid grid-cols-1 items-start gap-4 lg:grid-cols-[1fr_1.6fr]">
              <div className="cc-card p-6">
                <div className="cc-eyebrow mb-3">What the pathway missed</div>
                {summary.gaps.length === 0 ? (
                  <p style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>Nothing: every period reached its thresholds.</p>
                ) : (
                  <ul className="flex flex-col gap-3">
                    {summary.gaps.map((gap) => (
                      <li key={gap} className="flex items-start gap-2.5" style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--cc-ink)' }}>
                        <CircleAlert size={17} className="mt-0.5 shrink-0" style={{ color: 'var(--cc-red)' }} aria-hidden />
                        <span className="min-w-0">{gap}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <aside
                className="p-6"
                style={{ borderRadius: 'var(--cc-radius)', background: 'var(--cc-amber-bg)', border: '1px solid #e5bf92' }}
                aria-label="Read before using any number here"
              >
                <div className="mb-4 flex items-center gap-3">
                  <span
                    aria-hidden
                    className="inline-flex shrink-0 items-center justify-center rounded-xl"
                    style={{ width: 36, height: 36, background: '#fff', color: 'var(--cc-amber)' }}
                  >
                    <AlertTriangle size={18} />
                  </span>
                  <h2 style={{ fontSize: 17, fontWeight: 600, color: '#5f3f25' }}>Read before using any number here</h2>
                </div>
                <ol className="flex flex-col gap-3">
                  {simulation.caveats.map((caveat, index) => (
                    <li key={caveat} className="flex items-start gap-3" style={{ fontSize: 14, lineHeight: 1.6, color: '#5f3f25' }}>
                      <span
                        aria-hidden
                        className="cc-mono mt-0.5 inline-flex shrink-0 items-center justify-center rounded-full"
                        style={{ width: 22, height: 22, fontSize: 12, fontWeight: 700, background: '#fff', color: 'var(--cc-amber)' }}
                      >
                        {index + 1}
                      </span>
                      <span className="min-w-0">{caveat}</span>
                    </li>
                  ))}
                </ol>
              </aside>
            </div>
          </>
        )}
      </PageShell>
    </div>
  );
}
