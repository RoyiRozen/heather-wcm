import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock3,
  FileText,
  Pill,
  Stethoscope,
  Utensils,
  Users,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type {
  PatientStatusCitation,
  PatientStatusSnapshot,
  PatientStatusSummaryResponse,
  PatientStatusSymptomItem,
  PatientStatusTextItem,
  TranscriptCitation,
} from '../api';

interface PatientStatusSummaryPanelProps {
  response: PatientStatusSummaryResponse | null;
  fallbackSummary: string;
  journeyStatus?: string;
  onOpenCitation: (citation: TranscriptCitation) => void;
}

const medTone = {
  green: { label: 'Stable', bg: '#E5F0EA', fg: '#4E8C73' },
  yellow: { label: 'Watch', bg: '#F8EADB', fg: '#B57A43' },
  red: { label: 'High', bg: '#FBE7E0', fg: '#D2553F' },
  unknown: { label: 'Not recorded', bg: 'var(--cc-paper-2)', fg: 'var(--cc-ink-soft)' },
} as const;

function formatDate(value?: string | null): string {
  if (!value) return 'Not recorded';
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDateTime(value?: string | null): string {
  if (!value) return 'Not recorded';
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatWeight(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return 'Not recorded';
  return `${Number(value).toFixed(1)} lb`;
}

function transcriptCitation(citations: PatientStatusCitation[]): TranscriptCitation | null {
  return (
    citations.find((citation): citation is TranscriptCitation => citation.sourceType === 'transcript') ||
    null
  );
}

function CitationIcon({
  citations,
  onOpenCitation,
  label = 'Evidence',
}: {
  citations: PatientStatusCitation[];
  onOpenCitation: (citation: TranscriptCitation) => void;
  label?: string;
}) {
  const citation = transcriptCitation(citations);
  if (!citation) {
    return (
      <span
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
        title={citations[0]?.sourceType === 'chart' ? citations[0].label || citations[0].chartField : 'Chart evidence'}
        style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}
      >
        <FileText size={14} aria-hidden />
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenCitation(citation)}
      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition hover:brightness-95"
      title={label}
      style={{ background: 'rgba(167,207,242,0.26)', color: 'var(--cc-sky-deep)' }}
      aria-label={label}
    >
      <FileText size={14} aria-hidden />
    </button>
  );
}

function Section({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="h-full rounded-xl border p-4" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}>
      <div className="mb-3 flex items-center gap-2">
        {icon}
        <h4 className="text-[15px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
          {title}
        </h4>
      </div>
      {children}
    </section>
  );
}

function EmptyDash() {
  return (
    <span className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
      Not recorded
    </span>
  );
}

function TextItemList({
  items,
  onOpenCitation,
}: {
  items: PatientStatusTextItem[];
  onOpenCitation: (citation: TranscriptCitation) => void;
}) {
  if (!items.length) return <EmptyDash />;
  return (
    <div className="flex flex-col gap-3">
      {items.map((item, index) => (
        <div key={`${item.topic || 'item'}-${index}`} className="flex items-start justify-between gap-3">
          <p className="min-w-0 break-words text-sm leading-6" style={{ color: 'var(--cc-ink)' }}>
            {item.topic ? <span className="font-semibold capitalize">{item.topic}: </span> : null}
            {item.text}
          </p>
          <CitationIcon citations={item.citations} onOpenCitation={onOpenCitation} />
        </div>
      ))}
    </div>
  );
}

function SymptomBucket({
  title,
  items,
  onOpenCitation,
}: {
  title: string;
  items: PatientStatusSymptomItem[];
  onOpenCitation: (citation: TranscriptCitation) => void;
}) {
  return (
    <div>
      <p className="cc-eyebrow mb-2">{title}</p>
      {items.length ? (
        <div className="flex flex-col gap-3">
          {items.map((item, index) => (
            <div key={`${title}-${item.symptom}-${index}`} className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-words text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                  {item.symptom}
                </p>
                <p className="text-sm leading-6" style={{ color: 'var(--cc-ink-soft)' }}>
                  {item.text}
                </p>
                {item.lastMentionedAt && (
                  <p className="cc-mono mt-0.5 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                    {formatDate(item.lastMentionedAt)}
                  </p>
                )}
              </div>
              <CitationIcon citations={item.citations} onOpenCitation={onOpenCitation} />
            </div>
          ))}
        </div>
      ) : (
        <EmptyDash />
      )}
    </div>
  );
}

function FallbackSummary({
  fallbackSummary,
  journeyStatus,
}: {
  fallbackSummary: string;
  journeyStatus?: string;
}) {
  return (
    <div className="cc-card p-6">
      <div className="mb-2 flex items-center gap-2">
        <Stethoscope size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
        <h3 className="cc-display min-w-0 flex-1 truncate" style={{ fontSize: 16, fontWeight: 600 }}>
          Medical Summary
        </h3>
        {journeyStatus && (
          <span
            className="rounded-full px-2.5 py-0.5 text-xs font-semibold"
            style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }}
          >
            {journeyStatus}
          </span>
        )}
      </div>
      <p className="mb-4 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
        The current clinical and care-management context used across outreach.
      </p>
      <p className="whitespace-pre-line break-words text-[15px] leading-7" style={{ color: 'var(--cc-ink)' }}>
        {fallbackSummary}
      </p>
    </div>
  );
}

function MedicationDetails({
  snapshot,
  onOpenCitation,
}: {
  snapshot: PatientStatusSnapshot;
  onOpenCitation: (citation: TranscriptCitation) => void;
}) {
  const med = snapshot.medicationAdherence;
  const tone = medTone[med.status];
  return (
    <div className="group relative flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: tone.bg, color: tone.fg }}>
            {tone.label}
          </span>
          {med.lastDiscussedAt && (
            <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              {formatDate(med.lastDiscussedAt)}
            </span>
          )}
        </div>
        <p className="break-words text-sm leading-6" style={{ color: med.summary ? 'var(--cc-ink)' : 'var(--cc-ink-soft)' }}>
          {med.summary || 'Not recorded'}
        </p>
      </div>
      {med.citations.length > 0 && <CitationIcon citations={med.citations} onOpenCitation={onOpenCitation} />}

      {med.status !== 'green' && med.status !== 'unknown' && med.strugglingMeds.length > 0 && (
        <div
          className="pointer-events-none absolute right-0 top-12 z-10 hidden w-72 max-w-full rounded-xl border p-4 group-hover:block group-focus-within:block"
          style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)', boxShadow: 'var(--cc-shadow-lg)' }}
        >
          <div className="flex flex-col gap-2">
            {med.strugglingMeds.map((item) => (
              <div key={`${item.medicationName}-${item.reason}`} className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                    {item.medicationName}
                  </p>
                  <p className="text-[13px] leading-5" style={{ color: 'var(--cc-ink-soft)' }}>
                    {item.reason}
                  </p>
                </div>
                <span className="pointer-events-auto">
                  <CitationIcon citations={item.citations} onOpenCitation={onOpenCitation} />
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function PatientStatusSummaryPanel({
  response,
  fallbackSummary,
  journeyStatus,
  onOpenCitation,
}: PatientStatusSummaryPanelProps) {
  const snapshot = response?.snapshot;
  if (!snapshot) {
    return <FallbackSummary fallbackSummary={fallbackSummary} journeyStatus={journeyStatus} />;
  }

  const stateLabel =
    response.state === 'updating'
      ? 'Updating'
      : response.state === 'failed'
        ? 'Last completed'
        : response.enabled
          ? 'Current'
          : 'Off';

  return (
    <div className="cc-card overflow-hidden">
      <div className="p-6" style={{ background: 'linear-gradient(135deg, rgba(167,207,242,0.18), transparent 55%)' }}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Stethoscope size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
              <p className="cc-eyebrow">Patient status</p>
            </div>
            <h3 className="cc-display mt-1.5" style={{ fontSize: 18, fontWeight: 600 }}>
              Current snapshot
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}>
              {stateLabel}
            </span>
            <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              {formatDateTime(snapshot.generatedAt)}
            </span>
          </div>
        </div>

        {response.summaryRun?.careTeamRecommendation && (
          <div
            className="mt-5 flex items-start gap-3 rounded-xl border p-4"
            style={{ borderColor: '#cce3f7', background: 'var(--cc-sky-bg)' }}
          >
            <Stethoscope size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
            <div className="min-w-0">
              <p className="cc-eyebrow mb-1">Heather&apos;s note to the care team</p>
              <p className="break-words text-[15px] leading-7" style={{ color: 'var(--cc-ink)' }}>
                {response.summaryRun.careTeamRecommendation}
              </p>
            </div>
          </div>
        )}

        <div className="mt-5 grid gap-4 md:grid-cols-2">
          <Section icon={<Activity size={15} style={{ color: 'var(--cc-sky-deep)' }} />} title="Weight situation">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="cc-mono flex flex-wrap items-baseline gap-x-2" style={{ color: 'var(--cc-ink)' }}>
                  <span className="text-xl font-semibold">{formatWeight(snapshot.weight.lastWeightLbs)}</span>
                  <span className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                    / baseline {formatWeight(snapshot.weight.baselineWeightLbs).replace('Not recorded', 'not recorded')}
                  </span>
                </p>
                <p className="mt-1 flex items-center gap-1.5 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                  {snapshot.weight.stale && <Clock3 size={14} style={{ color: 'var(--cc-amber)' }} />}
                  {snapshot.weight.lastLoggedAt
                    ? `Last recorded ${formatDate(snapshot.weight.lastLoggedAt)}`
                    : 'Last recorded date not recorded'}
                </p>
              </div>
              <CitationIcon citations={snapshot.weight.citations} onOpenCitation={onOpenCitation} label="Chart evidence" />
            </div>
          </Section>

          <Section icon={<Pill size={15} style={{ color: 'var(--cc-lavender-deep)' }} />} title="Meds adherence">
            <MedicationDetails snapshot={snapshot} onOpenCitation={onOpenCitation} />
          </Section>
        </div>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <Section icon={<Utensils size={15} style={{ color: 'var(--cc-green)' }} />} title="Diet, activity, routines">
            <TextItemList items={snapshot.phrases} onOpenCitation={onOpenCitation} />
          </Section>

          <Section icon={<Users size={15} style={{ color: 'var(--cc-lavender-deep)' }} />} title="SDOH and context">
            <TextItemList items={snapshot.sdoh} onOpenCitation={onOpenCitation} />
          </Section>
        </div>

        <div className="mt-4">
          <Section icon={<AlertTriangle size={15} style={{ color: 'var(--cc-amber)' }} />} title="Symptoms">
            <div className="grid gap-x-6 gap-y-5 md:grid-cols-2">
              <SymptomBucket title="Baseline" items={snapshot.symptoms.baseline} onOpenCitation={onOpenCitation} />
              <SymptomBucket title="Elevated / new / worse" items={snapshot.symptoms.elevated} onOpenCitation={onOpenCitation} />
              <SymptomBucket title="Improved / resolved" items={snapshot.symptoms.improved} onOpenCitation={onOpenCitation} />
              <SymptomBucket title="Unclear / follow-up" items={snapshot.symptoms.unclear} onOpenCitation={onOpenCitation} />
            </div>
          </Section>
        </div>

        {response.state === 'updating' && (
          <div className="cc-banner cc-banner--info mt-4 items-center">
            <Clock3 size={16} style={{ flexShrink: 0 }} aria-hidden />
            Latest conversation is being incorporated.
          </div>
        )}
        {response.state === 'failed' && (
          <div className="cc-banner cc-banner--warn mt-4 items-center">
            <CheckCircle2 size={16} style={{ flexShrink: 0 }} aria-hidden />
            Showing the last completed snapshot.
          </div>
        )}
      </div>
    </div>
  );
}
