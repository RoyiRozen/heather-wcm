/**
 * Heather's running summary for the active patient — extracted from the Active
 * Patient card so it can sit in its own row on the dashboard (under the queue).
 * Self-contained: fetches the selected patient's memory topic summaries and, as
 * a fallback before those exist, a chart-derived medical summary. The title
 * stays put while the body scrolls once it outgrows the cap, with a soft fade
 * marking there is more below.
 */
import { useEffect, useRef, useState } from 'react';
import {
  api,
  type Patient,
  type PatientMemoryTopicSummary,
  type PatientMemoryTopic,
} from '../../api';
import { buildMedicalSummary } from '../../lib/command-center/patientData';
import CareNoteSummary from './CareNoteSummary';
import type { QueueRow } from './RiskQueue';

const TOPIC_LABEL: Record<PatientMemoryTopic, string> = {
  medications: 'Meds',
  weight: 'Weight',
  symptoms: 'Symptoms',
  diet: 'Diet',
  activity: 'Activity',
  sdoh: 'SDoH',
  caregiver: 'Caregiver',
  communication: 'Communication',
  goals: 'Goals',
  scheduling: 'Scheduling',
  other: 'Other',
};

export default function HeatherSummaryCard({ row }: { row: QueueRow | null }) {
  const [summaries, setSummaries] = useState<PatientMemoryTopicSummary[]>([]);
  const [fullPatient, setFullPatient] = useState<Patient | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!row) return;
    let active = true;
    setLoading(true);
    setSummaries([]);
    setFullPatient(null);
    Promise.all([
      api.getPatientMemoryTopicSummaries(row.patient.id),
      api.getPatient(row.patient.id).catch(() => null),
    ])
      .then(([s, details]) => {
        if (!active) return;
        setSummaries(s || []);
        setFullPatient(details?.patient ?? null);
      })
      .catch(() => {
        if (!active) return;
        setSummaries([]);
        setFullPatient(null);
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [row]);

  // Scroll affordance: the fade only shows while there is more content below
  // the fold of the capped body.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [moreBelow, setMoreBelow] = useState(false);
  const syncFade = () => {
    const el = bodyRef.current;
    setMoreBelow(!!el && el.scrollHeight - el.scrollTop - el.clientHeight > 8);
  };
  useEffect(() => {
    syncFade();
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncFade);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [summaries, fullPatient, loading, row]);

  if (!row) {
    return (
      <p style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--cc-ink-soft)' }}>
        Select a patient from the queue to see Heather's running summary.
      </p>
    );
  }

  const topSummaries = [...summaries]
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, 4);
  // Prefer the fully-loaded patient (richer patientProfile) for the chart-derived
  // fallback so the box populates even before Heather topic summaries exist.
  const medSummary = buildMedicalSummary(fullPatient ?? row.patient).slice(0, 4);

  return (
    <div className="relative">
      <div
        ref={bodyRef}
        onScroll={syncFade}
        className="cc-scroll overflow-y-auto"
        style={{ maxHeight: 560 }}
      >
        {loading ? (
          <div className="flex flex-col gap-2.5" aria-busy="true" aria-label="Loading summary">
            {[0, 1, 2].map((k) => (
              <span key={k} className="cc-skel" style={{ height: 12, borderRadius: 6, width: `${90 - k * 12}%` }} />
            ))}
          </div>
        ) : topSummaries.length ? (
          <div className="flex flex-col gap-4">
            {topSummaries.map((s) => (
              <div key={s.id}>
                <div className="cc-eyebrow mb-1.5">{TOPIC_LABEL[s.topic] ?? s.topic}</div>
                <CareNoteSummary text={s.currentSummary} compact />
              </div>
            ))}
          </div>
        ) : medSummary.length ? (
          <div className="flex flex-col gap-4">
            {medSummary.map((s) => (
              <div key={s.label}>
                <div className="cc-eyebrow mb-1.5">{s.label}</div>
                <CareNoteSummary text={s.text} compact />
              </div>
            ))}
          </div>
        ) : (
          <p style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--cc-ink-soft)' }}>
            No clinical summary on file yet. It populates after the first call, message, or case note.
          </p>
        )}
      </div>
      {moreBelow && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 h-12"
          style={{ background: 'linear-gradient(to top, var(--cc-card) 15%, rgba(255,255,255,0))' }}
        />
      )}
    </div>
  );
}
