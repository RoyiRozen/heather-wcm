/**
 * Care Team Command Center — the redesigned clinician home.
 *
 * Layout:
 *   ┌──────────────────────────────────────────────┐
 *   │  KPI strip (panel · red flags · due · done)    │
 *   ├───────────────────────────────┬────────────────┤
 *   │  High-Risk Patient Queue       │ Patient profile │
 *   │  (ranked)                      │ + Heather rail  │
 *   └───────────────────────────────┴────────────────┘
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, initiateCall, type Escalation, type Patient } from '../../api';
import { shouldThrottleCall } from '../../lib/callGuard';
import { dashboardWS } from '../../lib/dashboard-websocket';
import { ESCALATIONS_CHANGED_EVENT } from '../../lib/escalationRefresh';
import '../../lib/command-center/tokens.css';
import { PageHeader, PageShell, Spinner } from './primitives';
import RiskQueue, { FloatingCardTitle, buildQueue, type QueueRow } from './RiskQueue';
import PatientSummaryPanel from './PatientSummaryPanel';
import HeatherSummaryCard from './HeatherSummaryCard';

/**
 * Shared in-flight bootstrap so React StrictMode's double mount (and quick
 * remounts) issue a single POST instead of two. The server-side re-seed is
 * throttled too, but de-duping here avoids the redundant round-trip entirely.
 */
let bootstrapInFlight: ReturnType<typeof api.bootstrapCommandCenter> | undefined;
function bootstrapOnce() {
  if (!bootstrapInFlight) {
    bootstrapInFlight = api.bootstrapCommandCenter().finally(() => {
      bootstrapInFlight = undefined;
    });
  }
  return bootstrapInFlight;
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

/** Card container with the floating centred title tab it shares with the
 *  Patient Queue, so the two home-screen sections read as one system. */
function TitledCard({
  title,
  children,
  className = '',
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`cc-card relative max-w-full overflow-visible px-6 pb-6 pt-10 ${className}`}>
      <FloatingCardTitle>{title}</FloatingCardTitle>
      {children}
    </div>
  );
}

export default function CommandCenter() {
  const [patients, setPatients] = useState<Patient[]>([]);
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [query, setQuery] = useState('');

  const fetchQueueData = () =>
    Promise.all([api.getPatients(), api.getEscalations({ status: 'unreviewed' })]);

  const loadCommandCenterData = () =>
    bootstrapOnce()
      .catch((err) => console.error('Command Center bootstrap failed', err))
      .then(() => fetchQueueData());

  useEffect(() => {
    let active = true;
    loadCommandCenterData()
      .then(([p, e]) => {
        if (!active) return;
        setPatients(p);
        setEscalations(e);
      })
      .catch((err) => console.error('Command Center load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    dashboardWS.connect().catch(() => {
      // polling fallback inside dashboardWS
    });

    const refreshAlerts = () => {
      fetchQueueData()
        .then(([p, e]) => {
          setPatients(p);
          setEscalations(e);
        })
        .catch((err) => console.error('Command Center realtime refresh failed', err));
    };

    const unsubscribeEscalation = dashboardWS.on('escalation:created', refreshAlerts);
    const unsubscribeConnected = dashboardWS.on('connected', refreshAlerts);

    const onEscalationsChanged = () => refreshAlerts();
    window.addEventListener(ESCALATIONS_CHANGED_EVENT, onEscalationsChanged);

    return () => {
      unsubscribeEscalation();
      unsubscribeConnected();
      window.removeEventListener(ESCALATIONS_CHANGED_EVENT, onEscalationsChanged);
    };
  }, []);

  const allRows = useMemo(() => buildQueue(patients, escalations), [patients, escalations]);

  const rows = useMemo(() => {
    if (!query.trim()) return allRows;
    const q = query.toLowerCase();
    return allRows.filter((r) => {
      const name = `${r.patient.firstName ?? ''} ${r.patient.lastName ?? ''} ${r.patient.phone ?? ''}`.toLowerCase();
      return name.includes(q);
    });
  }, [allRows, query]);

  // Auto-select the highest-risk patient once data loads.
  useEffect(() => {
    if (!selectedId && allRows.length) setSelectedId(allRows[0].patient.id);
  }, [allRows, selectedId]);

  const selectedRow: QueueRow | null = useMemo(
    () => allRows.find((r) => r.patient.id === selectedId) ?? null,
    [allRows, selectedId],
  );

  const kpis = useMemo(() => {
    const redFlags = escalations.filter((e) => e.level === 'emergency' || e.level === 'urgent').length;
    const highRisk = allRows.filter((r) => r.risk.tier === 'red').length;
    const dueToday = patients.filter((p) => {
      if (!p.nextScheduledAt) return false;
      const d = new Date(p.nextScheduledAt);
      const now = new Date();
      return d.toDateString() === now.toDateString();
    }).length;
    const contactedToday = patients.filter((p) => {
      if (!p.lastContactAt) return false;
      return new Date(p.lastContactAt).toDateString() === new Date().toDateString();
    }).length;
    return { redFlags, highRisk, dueToday, contactedToday };
  }, [escalations, allRows, patients]);

  // Two escalation buckets, surfaced as distinct lanes on the board:
  //   emergency           → acute / 911-type, act now (red)
  //   urgent + moderate   → care-team review queue (sand/amber)
  // The dedicated alert lanes were removed; escalation severity now renders as a
  // pill directly on each risk-queue row (see RiskQueue).

  const handleOpenAlert = async (esc: Escalation) => {
    // Instead of navigating to the alert page, place a call immediately.
    if (shouldThrottleCall(esc.patientId)) {
      console.log('Call throttled for alert', esc.id);
      return;
    }

    try {
      await initiateCall(esc.patientId, 'Care Team', `Follow-up on alert: ${esc.reason}`);
      console.log('Initiated call for alert', esc.id);
    } catch (err) {
      console.error('Failed to initiate call for alert', err);
      window.alert('Could not place call for this alert.');
    }
  };

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          center
          eyebrow="Care Team · Clinician Dashboard"
          title={
            <>
              {greeting()} ,{' '}
              {loading ? (
                <span style={{ color: 'var(--cc-ink-faint)' }}>Loading your panel…</span>
              ) : (
                <span style={{ color: 'var(--cc-red)' }}>
                  <span style={{ fontWeight: 700 }}>{kpis.highRisk}</span>{' '}
                  {kpis.highRisk === 1 ? 'patient needs' : 'patients need'} you!
                </span>
              )}
            </>
          }
        />

        {/* Everything below the centred greeting is pushed down 7% of the
            viewport height per design. */}
        <div style={{ marginTop: '7vh' }}>
        {/* Main — the active patient (profile snapshot, contact attempts, Heather's
            summary, care context) on the left; the ranked patient queue fills the
            rest. `mt-4` clears the floating title tabs below the masthead; the
            larger row gap does the same when the columns stack. */}
        {loading ? (
          <Spinner />
        ) : (
          <div className="mt-4 grid grid-cols-1 gap-x-6 gap-y-10 lg:grid-cols-[minmax(0,520px)_minmax(0,1fr)] lg:items-stretch">
            {/* Column 1 — the active patient card, stretched to match the height
                of column 2 (queue + Heather's summary) so their bottoms align. */}
            <aside className="flex min-w-0 flex-col">
              <TitledCard title="Active Patient" className="lg:flex-1">
                <PatientSummaryPanel row={selectedRow} />
              </TitledCard>
            </aside>

            {/* Column 2 — two rows: the ranked patient queue, then Heather's
                running summary for whichever patient is active. */}
            <div className="flex min-w-0 flex-col gap-10">
              {/* The patient queue (stats tiles removed 2026-08-21 per Royi) */}
              <section className="min-w-0">
                <RiskQueue
                  rows={rows}
                  selectedId={selectedId}
                  onSelect={(r) => setSelectedId(r.patient.id)}
                  onOpenAlert={handleOpenAlert}
                  query={query}
                  onQueryChange={(q: string) => setQuery(q)}
                />
              </section>

              <section className="min-w-0">
                <TitledCard title="Heather's Summary">
                  <HeatherSummaryCard row={selectedRow} />
                </TitledCard>
              </section>
            </div>
          </div>
        )}
        </div>
      </PageShell>
    </div>
  );
}
