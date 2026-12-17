/**
 * Episode simulation — three fictional ED patients, seven days each.
 *
 * The proof you can put on a screen without a real patient: pick an archetype
 * and watch one patient move through one pathway, day by day — what Heather
 * found, what she closed herself, and the few things that reached a navigator,
 * each with a proposed action. Route: /clinician-dashboard/episode-simulation.
 * Data: GET /api/ed-episode-simulation/run/:key — a pure, deterministic run
 * over fictional data (apps/api/src/lib/ed-episode-simulation.ts), which walks
 * the REAL routing table, requirement state machine, scheduling math, episode
 * assembler and resolution ledger. Nothing here is a mockup, and nothing here
 * is a real person.
 *
 * The day-by-day view is `EpisodePanel`, the same component the patient page
 * will use for a real episode.
 *
 * Brand rules: signature backdrop + BrandWaves from the shell, Poppins, warm
 * status accents, pill badges, no colored left strokes. Copy says "navigator".
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, FlaskConical, Receipt, Route, Timer } from 'lucide-react';
import {
  edEpisodeReceiptUrl,
  fetchEdEpisodeArchetypes,
  fetchEdEpisodeSimulation,
  type EpisodeArchetypeSummary,
  type EpisodeSimulationRun,
} from '../../api/ed-episode';
import EpisodePanel from './EpisodePanel';
import { ActionButton, PageHeader, PageShell, SectionTitle, Spinner } from './primitives';
import '../../lib/command-center/tokens.css';

function readable(value: string): string {
  return value.replace(/[_-]+/g, ' ');
}

function ArchetypePicker({
  archetypes,
  selected,
  onSelect,
}: {
  archetypes: EpisodeArchetypeSummary[];
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Episode archetype"
      style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}
    >
      {archetypes.map((archetype) => {
        const active = archetype.key === selected;
        return (
          <button
            key={archetype.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onSelect(archetype.key)}
            style={{
              padding: '8px 14px',
              borderRadius: 999,
              border: `1px solid ${active ? '#4E7BA6' : 'var(--cc-line, #E6E1DC)'}`,
              background: active ? '#EAF2FA' : '#fff',
              color: active ? '#4E7BA6' : 'var(--cc-ink, #2B2A29)',
              fontSize: 13,
              fontWeight: active ? 600 : 500,
              cursor: 'pointer',
            }}
          >
            {archetype.label}
          </button>
        );
      })}
    </div>
  );
}

function SimulationBanner() {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        padding: '12px 14px',
        borderRadius: 12,
        background: '#F8EADB',
        color: '#B57A43',
        fontSize: 13,
        lineHeight: 1.55,
      }}
    >
      <FlaskConical size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
      <span>
        <strong style={{ fontWeight: 600 }}>Simulation.</strong> Every patient, clinic, phone
        number and quote below is fictional. The events are scripted; the routing, the state
        changes, the scheduling and every count are produced by the same code that runs for a real
        patient.
      </span>
    </div>
  );
}

function MechanicsCard({ run }: { run: EpisodeSimulationRun }) {
  return (
    <section
      style={{
        borderRadius: 14,
        border: '1px solid var(--cc-line, #E6E1DC)',
        background: '#fff',
        padding: 18,
      }}
    >
      <SectionTitle sub="Produced by the real modules, not written into the script">
        How it was decided
      </SectionTitle>

      <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <div className="cc-eyebrow" style={{ fontSize: 10.5, display: 'flex', alignItems: 'center', gap: 6 }}>
            <Route size={13} aria-hidden /> Routing
          </div>
          {run.routing.map((entry) => (
            <div key={entry.requirementId} style={{ marginTop: 6, fontSize: 13, lineHeight: 1.55 }}>
              <strong style={{ fontWeight: 600 }}>
                {readable(entry.requirementType)}
                {entry.specialty ? ` (${readable(entry.specialty)})` : ''}
              </strong>{' '}
              → {readable(entry.decision.action)}
              {entry.destinationKind ? ` · ${readable(entry.destinationKind)}` : ''}
              <ul style={{ margin: '4px 0 0', paddingLeft: 18, color: '#7A7370', fontSize: 12.5 }}>
                {(entry.decision.basis ?? []).map((basis) => (
                  <li key={basis}>{basis}</li>
                ))}
                {(entry.decision.secondary ?? []).map((secondary) => (
                  <li key={secondary.destinationId}>
                    {readable(secondary.kind)}: {secondary.reason}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div>
          <div className="cc-eyebrow" style={{ fontSize: 10.5, display: 'flex', alignItems: 'center', gap: 6 }}>
            <Timer size={13} aria-hidden /> Scheduling
          </div>
          <p style={{ margin: '6px 0 0', fontSize: 13, lineHeight: 1.55 }}>
            {run.scheduling.deferral ? (
              <>
                The same-day call fell outside the calling window, so the scheduler moved it to the
                next morning ({readable(run.scheduling.deferral.reason)}).
              </>
            ) : (
              <>The same-day call landed inside the calling window and was placed as requested.</>
            )}
          </p>
        </div>

        <div>
          <div className="cc-eyebrow" style={{ fontSize: 10.5 }}>
            Diagnosis module
          </div>
          <p style={{ margin: '6px 0 0', fontSize: 13, lineHeight: 1.55 }}>
            {run.diagnosisModule.label}{' '}
            <span style={{ color: '#7A7370' }}>
              ({run.diagnosisModule.kind === 'generic'
                ? 'built from the discharge document'
                : 'keyed module'}
              )
            </span>
          </p>
        </div>
      </div>
    </section>
  );
}

export default function EpisodeSimulation() {
  const [archetypes, setArchetypes] = useState<EpisodeArchetypeSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [run, setRun] = useState<EpisodeSimulationRun | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchEdEpisodeArchetypes()
      .then((res) => {
        if (cancelled) return;
        setArchetypes(res.archetypes);
        setSelected((current) => current ?? res.archetypes[0]?.key ?? null);
      })
      .catch(() => {
        if (!cancelled) {
          setError('The episode simulation is unavailable.');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const load = useCallback((key: string) => {
    let cancelled = false;
    setLoading(true);
    fetchEdEpisodeSimulation(key)
      .then((res) => {
        if (cancelled) return;
        setRun(res);
        setError(null);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setError('This archetype could not be simulated.');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selected) return undefined;
    return load(selected);
  }, [selected, load]);

  return (
    <PageShell>
      <PageHeader
        eyebrow="Clinician Dashboard · simulation"
        title="Episode simulation"
        sub="One patient, seven days, one pathway: three fictional ED discharges walked through the real machinery."
        actions={
          selected && (
            <ActionButton
              onClick={() => window.open(edEpisodeReceiptUrl(selected), '_blank', 'noopener')}
            >
              <Receipt size={15} aria-hidden /> Download receipt
            </ActionButton>
          )
        }
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <SimulationBanner />

        {archetypes.length > 0 && (
          <ArchetypePicker archetypes={archetypes} selected={selected} onSelect={setSelected} />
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
            }}
          >
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
            <span>{error}</span>
          </div>
        )}

        {loading && !run && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: 48 }}>
            <Spinner />
          </div>
        )}

        {run && (
          <>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--cc-ink-soft, #7A7370)' }}>
              {run.episode.patientLabel} · {readable(run.episode.pathway.payerClass)} ·{' '}
              {run.episode.pathway.language} · {readable(run.episode.pathway.presetKey)}
            </p>
            <EpisodePanel episode={run.episode} />
            <MechanicsCard run={run} />
            <section
              style={{
                borderRadius: 14,
                border: '1px solid var(--cc-line, #E6E1DC)',
                background: '#fff',
                padding: 18,
              }}
            >
              <SectionTitle sub="What the ED team reads and corrects">Day by day</SectionTitle>
              <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 13.5, lineHeight: 1.65 }}>
                {run.narrative.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            </section>
          </>
        )}
      </div>
    </PageShell>
  );
}
