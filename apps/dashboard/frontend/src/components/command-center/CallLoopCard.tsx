/**
 * CallLoopCard — the full outreach loop for one patient, in a single card.
 *
 * Self-contained: pass a patientId and it fetches everything it needs and
 * composes already-shipped pieces (no rebuilds):
 *   • Escalation RED / YELLOW zone   ← escalation level
 *   • Latest call summary                    ← AIInteraction.summary
 *   • Recording (play)                       ← CallRecordingsSection
 *   • Next scheduled call                    ← patient.nextScheduledAt
 *   • Contact status + attempt history       ← deriveContactSummary
 *
 * Drop-in anywhere with `<CallLoopCard patientId={id} />` — no edits to the
 * surrounding view required.
 */
import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, Bell, Calendar, FileText, PhoneCall } from 'lucide-react';
import { CardHeader } from './primitives';
import {
  api,
  type AIInteraction,
  type CallHistoryEntry,
  type Escalation,
  type Patient,
} from '../../api';
import '../../lib/command-center/tokens.css';
import {
  deriveContactSummary,
  CONTACT_STATUS_LABEL,
  type ContactSummary,
} from '../../lib/command-center/contactStatus';
import { deriveCompositeEscalation } from '../../lib/command-center/compositeEscalation';
import CallRecordingsSection from '../patients/CallRecordingsSection';

type Zone = 'red' | 'yellow';

const ZONE_META: Record<Zone, { label: string; fg: string; bg: string; icon: React.ReactNode }> = {
  red: { label: 'RED: emergency', fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)', icon: <AlertTriangle size={15} /> },
  yellow: { label: 'YELLOW: needs review', fg: '#B57A43', bg: '#F8EADB', icon: <Bell size={15} /> },
};

const CONTACT_FG: Record<ContactSummary['status'], string> = {
  reached: 'var(--cc-green)',
  attempting: '#B57A43',
  unable_to_contact: 'var(--cc-red)',
  no_attempts: 'var(--cc-ink-faint)',
};

function deriveZone(escalations: Escalation[]): Zone | null {
  const open = escalations.filter((e) => e.status !== 'resolved');
  if (open.some((e) => e.level === 'emergency')) return 'red';
  if (open.some((e) => e.level === 'urgent' || e.level === 'moderate')) return 'yellow';
  return null;
}

function fmtDateTime(value?: string | null): string {
  if (!value) return 'n/a';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return 'n/a';
  return d.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function fmtAttemptDate(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return 'n/a';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function Section({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        {icon}
        <h4 className="cc-eyebrow" style={{ margin: 0 }}>{title}</h4>
      </div>
      {children}
    </div>
  );
}

export default function CallLoopCard({
  patientId,
  collapsibleId,
  showRecording = true,
}: {
  patientId: string;
  collapsibleId?: string;
  /** When false, the recording player is omitted (e.g. surfaced elsewhere). */
  showRecording?: boolean;
}) {
  const [patient, setPatient] = useState<Patient | null>(null);
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [interactions, setInteractions] = useState<AIInteraction[]>([]);
  const [calls, setCalls] = useState<CallHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);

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
    Promise.all([
      api.getPatient(patientId),
      api.getCallHistory(patientId).then((r) => r.calls ?? []).catch(() => [] as CallHistoryEntry[]),
    ])
      .then(([details, callHistory]) => {
        if (!active) return;
        setPatient(details.patient);
        setEscalations(details.escalations || []);
        setInteractions(details.aiInteractions || []);
        setCalls(callHistory);
      })
      .catch((err) => console.error('CallLoopCard load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [patientId]);

  if (loading) {
    return (
      <div className="cc-card p-5" role="status" aria-label="Loading care loop">
        <div className="cc-skel h-20 rounded-xl" />
      </div>
    );
  }

  const zone = deriveZone(escalations);
  const zm = zone ? ZONE_META[zone] : null;
  const openEsc = escalations.filter((e) => e.status !== 'resolved');
  const topEsc = [...openEsc].sort((a, b) =>
    a.level === 'emergency' ? -1 : b.level === 'emergency' ? 1 : 0,
  )[0];
  // Composite view when several concerns are open at once — name the
  // contributing signals instead of showing only the single top reason.
  const composite = deriveCompositeEscalation(escalations);

  const latestCall = [...interactions]
    .filter((i) => i.channel === 'voice')
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0]
    ?? [...interactions].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];

  const contact = deriveContactSummary(calls);

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-5"
    >
      {/* Header — shared CardHeader so it matches Call schedule, Appointments,
          and the inline panels. Zone badge rides in the action slot. */}
      <CardHeader
        icon={<PhoneCall size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
        title="Care loop"
        collapsible={Boolean(collapsibleId)}
        open={collOpen}
        onToggle={toggleColl}
        className={collOpen ? 'mb-4' : undefined}
        action={
          zm ? (
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold"
              style={{ color: zm.fg, background: zm.bg }}
              title="Escalation zone from the most severe open alert"
            >
              {zm.icon}
              {zm.label}
            </span>
          ) : undefined
        }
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
      <div className="flex flex-col gap-5">
        {/* Escalation reason (when a zone is active). With multiple concurrent
            alerts, lead with a composite signal line, then the top reason. */}
        {topEsc && (
          <Section
            icon={<AlertTriangle size={14} style={{ color: zm?.fg || '#B57A43' }} />}
            title={composite && composite.count > 1 ? `Open escalations - ${composite.count} concurrent` : 'Open escalation'}
          >
            {composite && composite.count > 1 && (
              <div className="mb-1.5 flex flex-wrap gap-1.5">
                {composite.signals.map((s) => (
                  <span
                    key={s}
                    className="rounded-full px-2 py-0.5 text-xs font-medium"
                    style={{ color: zm?.fg || '#B57A43', background: zm?.bg || '#F8EADB' }}
                  >
                    {s}
                  </span>
                ))}
              </div>
            )}
            <p className="text-sm" style={{ color: 'var(--cc-ink)' }}>{topEsc.reason}</p>
          </Section>
        )}

        {/* Latest call summary */}
        <Section icon={<FileText size={14} style={{ color: 'var(--cc-lavender-deep)' }} />} title="Latest call summary">
          {latestCall?.summary ? (
            <p className="text-sm" style={{ color: 'var(--cc-ink)', whiteSpace: 'pre-wrap' }}>{latestCall.summary}</p>
          ) : (
            <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>No call summary yet.</p>
          )}
        </Section>

        {/* Next scheduled + contact status, side by side */}
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Section icon={<Calendar size={14} style={{ color: 'var(--cc-sky-deep)' }} />} title="Next scheduled call">
            <p className="text-sm font-medium" style={{ color: patient?.nextScheduledAt ? 'var(--cc-ink)' : 'var(--cc-ink-faint)' }}>
              {patient?.nextScheduledAt ? fmtDateTime(patient.nextScheduledAt) : 'None scheduled'}
            </p>
          </Section>

          <Section icon={<PhoneCall size={14} style={{ color: 'var(--cc-sky-deep)' }} />} title="Contact status">
            <p className="text-sm font-semibold" style={{ color: CONTACT_FG[contact.status] }}>
              {CONTACT_STATUS_LABEL[contact.status]}
            </p>
            {contact.attempts.length > 0 && (
              <div className="mt-1.5 flex flex-col gap-1">
                {contact.attempts.slice(0, 4).map((a) => (
                  <div key={a.callSid} className="flex items-center justify-between gap-2 text-xs">
                    <span style={{ color: 'var(--cc-ink-soft)' }}>{a.label}</span>
                    <span className="cc-mono" style={{ color: 'var(--cc-ink-faint)' }}>{fmtAttemptDate(a.at)}</span>
                  </div>
                ))}
                {contact.attempts.length > 4 && (
                  <span className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
                    +{contact.attempts.length - 4} earlier attempts
                  </span>
                )}
              </div>
            )}
          </Section>
        </div>

        {/* Recording */}
        {showRecording && (
          <Section icon={<PhoneCall size={14} style={{ color: 'var(--cc-peach)' }} />} title="Recording">
            <CallRecordingsSection patientId={patientId} />
          </Section>
        )}
      </div>
      </motion.div>
      )}
      </AnimatePresence>
    </motion.div>
  );
}
