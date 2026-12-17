/**
 * Heather Activity — per-patient timeline (Laura's units, Wave 6). Read-only
 * lens over calls, findings, escalations (with destination / outcome /
 * verification), resolutions and open items for the last N days. Fetches
 * GET /api/heather-activity/patients/:id (dashboard-auth only; carries PHI).
 */
import { useEffect, useState } from 'react';
import { Phone, PhoneOff, Siren, Sparkles, MapPinned, CheckCircle2, ShieldAlert, ListTodo } from 'lucide-react';
import { apiFetch } from '../../api';
import '../../lib/command-center/tokens.css';

type EventKind = 'contact' | 'finding' | 'escalation' | 'disposition' | 'verification' | 'resolution' | 'open_item';

interface ActivityEvent {
  at: string;
  kind: EventKind;
  title: string;
  detail?: string | null;
  severity?: 'emergency' | 'urgent' | 'moderate' | null;
  refId?: string | null;
  meta?: Record<string, unknown>;
}

interface Timeline {
  patientId: string;
  period: { start: string; end: string };
  counts: { contacts: number; contactsReached: number; findings: number; escalations: number; resolutions: number; openItems: number };
  events: ActivityEvent[];
}

const KIND_META: Record<EventKind, { icon: typeof Phone; color: string; label: string }> = {
  contact: { icon: Phone, color: 'var(--cc-sky-deep)', label: 'Contact' },
  finding: { icon: Sparkles, color: 'var(--cc-lavender-deep)', label: 'Finding' },
  escalation: { icon: Siren, color: '#D2553F', label: 'Escalation' },
  disposition: { icon: MapPinned, color: '#4E7BA6', label: 'Routed' },
  verification: { icon: CheckCircle2, color: '#4E8C73', label: 'Verified' },
  resolution: { icon: CheckCircle2, color: '#4E8C73', label: 'Closed' },
  open_item: { icon: ListTodo, color: '#B57A43', label: 'Open' },
};

export default function HeatherActivityTimeline({ patientId, days = 30 }: { patientId: string; days?: number }) {
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    apiFetch(`/api/heather-activity/patients/${patientId}?days=${days}`)
      .then((res: Timeline) => {
        if (!active) return;
        setTimeline(res);
        setError(null);
      })
      .catch((err: unknown) => active && setError(err instanceof Error ? err.message : 'Failed to load activity'))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [patientId, days]);

  if (loading) {
    return (
      <div className="flex flex-col gap-3" role="status" aria-label="Loading Heather's activity">
        <div className="cc-skel h-8 rounded-full" />
        <div className="cc-skel h-14 rounded-xl" />
        <div className="cc-skel h-14 rounded-xl" />
      </div>
    );
  }
  if (error) {
    return <div className="cc-banner cc-banner--error">{error}</div>;
  }
  if (!timeline || timeline.events.length === 0) {
    return (
      <div className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
        No Heather activity in the last {days} days.
      </div>
    );
  }

  const c = timeline.counts;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap gap-2">
        {[
          ['Contacts', `${c.contactsReached}/${c.contacts} reached`],
          ['Findings', String(c.findings)],
          ['Escalations', String(c.escalations)],
          ['Closed', String(c.resolutions)],
          ['Open', String(c.openItems)],
        ].map(([label, value]) => (
          <span key={label} className="cc-mono rounded-full px-3 py-1 text-[13px] font-medium" style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}>
            {label}: <span className="font-semibold" style={{ color: 'var(--cc-ink)' }}>{value}</span>
          </span>
        ))}
      </div>
      <ol className="flex flex-col">
        {[...timeline.events].reverse().map((event, index) => {
          const meta = KIND_META[event.kind];
          const Icon = event.kind === 'contact' && /not reached/i.test(event.title) ? PhoneOff : event.kind === 'verification' && /exception/i.test(event.title) ? ShieldAlert : meta.icon;
          return (
            <li key={`${event.kind}-${event.refId ?? index}-${event.at}`} className="flex gap-3 border-b py-3 first:pt-0 last:border-0 last:pb-0" style={{ borderColor: 'var(--cc-line)' }}>
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full" style={{ background: 'var(--cc-paper-2)', color: meta.color }}>
                <Icon size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="break-words text-[15px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>{event.title}</span>
                  <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>{new Date(event.at).toLocaleString()}</span>
                  {event.severity && (
                    <span className="rounded-full px-2.5 py-0.5 text-xs font-bold uppercase tracking-wide" style={{ background: event.severity === 'emergency' ? '#FBE7E0' : '#F8EADB', color: event.severity === 'emergency' ? '#D2553F' : '#B57A43' }}>
                      {event.severity}
                    </span>
                  )}
                </div>
                {event.detail && (
                  <p className="mt-1 break-words text-sm" style={{ color: 'var(--cc-ink-soft)', lineHeight: 1.5, whiteSpace: 'pre-line' }}>
                    {event.detail.length > 360 ? `${event.detail.slice(0, 357)}…` : event.detail}
                  </p>
                )}
                {event.kind === 'escalation' && event.meta && (
                  <div className="cc-mono mt-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                    {String(event.meta.status)}
                    {event.meta.actualDisposition ? ` · routed: ${String(event.meta.actualDisposition).replace(/_/g, ' ')}` : ''}
                    {event.meta.dispositionOutcome && event.meta.dispositionOutcome !== 'pending' ? ` · outcome: ${String(event.meta.dispositionOutcome).replace(/_/g, ' ')}` : ''}
                    {event.meta.verificationState && event.meta.verificationState !== 'none' ? ` · verification: ${String(event.meta.verificationState).replace(/_/g, ' ')}` : ''}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
