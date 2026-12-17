/**
 * Episode closures — the ED episode closure notes waiting for a human
 * (FEATURE_ED_EPISODE_TRACKING).
 *
 * Heather drafts one closure note per ED episode when the plan says close
 * (symptoms resolved or the 7-day window is over). Nothing is closed until an
 * ED clinician approves it here; "Return" sends it back for more follow-up.
 * Admins and ED-department users can review (the API enforces both and the
 * org scope). Admins also get the de-identified follow-up study CSV.
 *
 * Route: /clinician-dashboard/episode-closures. Brand rules: Poppins via the
 * command-center tokens, warm status pills, no colored left strokes.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ClipboardCheck, Download } from 'lucide-react';
import {
  downloadFollowUpsCsv,
  fetchClosures,
  fetchEpisodesStatus,
  reviewClosure,
  type ClosureItem,
  type ClosureStatus,
} from '../../api/ed-episodes';
import { FollowUpStatusPill, HIGH, NEUTRAL, NOT_RECORDED, Pill, ScorePill, STABLE, WATCH, followUpLabel, formatDay } from './EdEpisodePanel';
import { PageHeader, PageShell, Spinner } from './primitives';
import '../../lib/command-center/tokens.css';

/** The app routes on pathname + popstate (no router) — same helper as other command-center pages. */
function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

const SOFT = 'var(--cc-ink-soft, #7A7370)';
const LINE = 'var(--cc-line, #E6E1DC)';

const CARD: React.CSSProperties = {
  borderRadius: 14,
  border: `1px solid ${LINE}`,
  background: '#fff',
  padding: 16,
};

const TABS: Array<{ key: ClosureStatus; label: string }> = [
  { key: 'pending_review', label: 'Waiting for review' },
  { key: 'approved', label: 'Approved' },
  { key: 'returned', label: 'Returned' },
];

const STATUS_PILL: Record<ClosureStatus, { label: string; tone: { bg: string; fg: string } }> = {
  pending_review: { label: 'Waiting for review', tone: WATCH },
  approved: { label: 'Approved', tone: STABLE },
  returned: { label: 'Returned', tone: NEUTRAL },
};

const TOPIC_LABEL: Record<string, string> = {
  RETURN_PRECAUTIONS: 'When to come back or call 911',
  MEDICATIONS_START: 'New medicines',
  MEDICATIONS_CHANGE_STOP: 'Medicines to change or stop',
  FOLLOW_UP_APPOINTMENTS: 'Follow-up appointments',
  PENDING_RESULTS: 'Pending results',
  DIAGNOSIS_AND_UNCERTAINTY: 'Diagnosis and uncertainty',
  HOME_CARE: 'Home care',
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ marginTop: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: SOFT, marginBottom: 4 }}>{title}</div>
      {children}
    </div>
  );
}

function ClosureCard({ item, onReviewed }: { item: ClosureItem; onReviewed: () => void }) {
  const note = item.note ?? {};
  const [reviewerNote, setReviewerNote] = useState('');
  const [busy, setBusy] = useState<'approve' | 'return' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = item.status === 'pending_review';

  const act = async (decision: 'approve' | 'return') => {
    setBusy(decision);
    setError(null);
    try {
      await reviewClosure(item.id, decision, reviewerNote.trim() || undefined);
      onReviewed();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Review failed');
    } finally {
      setBusy(null);
    }
  };

  const byChannel = note.contacts?.byChannel ?? {};
  return (
    <section style={CARD}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <h3 className="cc-display" style={{ flex: '1 1 auto', minWidth: 0, margin: 0, fontSize: 16, fontWeight: 600 }}>
          <a
            href={`/clinician-dashboard/patient/${item.patientId}`}
            onClick={(e) => {
              e.preventDefault();
              navigate(`/clinician-dashboard/patient/${item.patientId}`);
            }}
            style={{ color: 'inherit', textDecoration: 'none' }}
          >
            {item.patientName}
          </a>
        </h3>
        <Pill label={item.reason === 'resolved' ? 'Symptoms resolved' : '7-day window complete'} tone={NEUTRAL} />
        <Pill {...STATUS_PILL[item.status]} />
        <span style={{ fontSize: 12, color: SOFT }}>Drafted {formatDay(item.createdAt)}</span>
      </div>

      <p style={{ margin: '8px 0 0', fontSize: 14, lineHeight: 1.5, color: 'var(--cc-ink)' }}>{item.summary ?? NOT_RECORDED}</p>

      {item.reviewChecklist.length > 0 && (
        <div
          role="note"
          style={{ marginTop: 12, padding: '10px 12px', borderRadius: 12, background: HIGH.bg, color: HIGH.fg, fontSize: 13, lineHeight: 1.5 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
            <AlertTriangle size={14} aria-hidden /> Check before approving
          </div>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {item.reviewChecklist.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', columnGap: 20 }}>
        <Section title="Contacts">
          <p style={{ margin: 0, fontSize: 13, color: 'var(--cc-ink)' }}>
            {note.contacts
              ? `${note.contacts.reached} of ${note.contacts.total} reached · ${byChannel.call ?? 0} call${(byChannel.call ?? 0) === 1 ? '' : 's'}, ${byChannel.sms ?? 0} text${(byChannel.sms ?? 0) === 1 ? '' : 's'}`
              : NOT_RECORDED}
          </p>
        </Section>
        <Section title="Final symptom status">
          <p style={{ margin: 0, fontSize: 13, color: 'var(--cc-ink)' }}>{note.finalSymptomStatus ?? NOT_RECORDED}</p>
        </Section>
      </div>

      <Section title="Questions and where they were answered from">
        {note.questions?.length ? (
          <ul style={{ margin: 0, padding: 0 }}>
            {note.questions.map((q, i) => (
              <li key={i} style={{ listStyle: 'none', padding: '6px 0', borderTop: `1px solid ${LINE}`, fontSize: 13, lineHeight: 1.5 }}>
                <span style={{ color: 'var(--cc-ink)' }}>&ldquo;{q.question}&rdquo;</span>
                <span style={{ display: 'block', color: /NOT ANSWERED/.test(q.answeredFrom) ? HIGH.fg : SOFT, fontSize: 12 }}>
                  {q.answeredFrom}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p style={{ margin: 0, fontSize: 13, color: SOFT }}>No questions asked.</p>
        )}
      </Section>

      <Section title="Teach-back gap profile">
        {note.gapProfile?.length ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {note.gapProfile.map((g) => (
              <div key={g.topic} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <span style={{ flex: '1 1 200px', minWidth: 0, color: 'var(--cc-ink)' }}>{TOPIC_LABEL[g.topic] ?? g.topic}</span>
                <ScorePill score={g.preScore} prefix="Pre" />
                <ScorePill score={g.effectiveScore} prefix="Final" />
              </div>
            ))}
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 13, color: SOFT }}>{NOT_RECORDED}</p>
        )}
      </Section>

      <Section title="Follow-ups">
        {note.followUps?.length ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {note.followUps.map((f, i) => (
              <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--cc-ink)' }}>
                {followUpLabel(f.type, f.specialty)} <FollowUpStatusPill status={f.status} />
              </span>
            ))}
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 13, color: SOFT }}>{NOT_RECORDED}</p>
        )}
      </Section>

      {pending ? (
        <div style={{ marginTop: 14, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <input
            aria-label="Reviewer note"
            value={reviewerNote}
            onChange={(e) => setReviewerNote(e.target.value)}
            maxLength={2000}
            placeholder="Note (optional; say why if returning)"
            style={{ flex: '1 1 240px', minWidth: 0, borderRadius: 10, border: `1px solid ${LINE}`, padding: '7px 10px', fontSize: 13, fontFamily: 'inherit' }}
          />
          <button type="button" className="cc-btn cc-btn--primary" disabled={busy !== null} onClick={() => act('approve')}>
            {busy === 'approve' ? 'Approving…' : 'Approve and close'}
          </button>
          <button type="button" className="cc-btn" disabled={busy !== null} onClick={() => act('return')}>
            {busy === 'return' ? 'Returning…' : 'Return for follow-up'}
          </button>
          {error && (
            <span role="alert" style={{ flexBasis: '100%', fontSize: 12.5, color: HIGH.fg }}>
              {error}
            </span>
          )}
        </div>
      ) : (
        <p style={{ margin: '12px 0 0', fontSize: 12.5, color: SOFT }}>
          Reviewed {formatDay(item.reviewedAt)}
          {item.reviewerNote ? `: “${item.reviewerNote}”` : ''}
        </p>
      )}
    </section>
  );
}

export default function EpisodeClosures() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [canExport, setCanExport] = useState(false);
  const [tab, setTab] = useState<ClosureStatus>('pending_review');
  const [items, setItems] = useState<ClosureItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const load = useCallback(async () => {
    try {
      setError(null);
      setItems((await fetchClosures(tab)).closures);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load closures');
    }
  }, [tab]);

  useEffect(() => {
    let cancelled = false;
    fetchEpisodesStatus()
      .then((s) => {
        if (cancelled) return;
        setEnabled(Boolean(s.enabled));
        setCanExport(Boolean(s.canExport));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    setItems(null);
    void load();
  }, [enabled, load]);

  const download = async () => {
    setDownloading(true);
    try {
      await downloadFollowUpsCsv();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <PageShell>
      <PageHeader
        eyebrow="Clinician Dashboard · ED episodes"
        title="Episode closures"
        sub="Heather drafts a closure note when an ED episode is ready to close. Nothing closes until you approve it."
        actions={
          enabled && canExport ? (
            <button type="button" className="cc-btn" onClick={download} disabled={downloading}>
              <Download size={14} aria-hidden /> {downloading ? 'Preparing…' : 'Follow-up study CSV'}
            </button>
          ) : undefined
        }
      />

      {enabled === false && <p style={{ fontSize: 14, color: SOFT }}>Episode closures are not available.</p>}

      {enabled && (
        <div role="tablist" aria-label="Closure status" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={`cc-btn${tab === t.key ? ' cc-btn--primary' : ''}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      {error && (
        <div
          role="alert"
          style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '12px 14px', borderRadius: 12, background: HIGH.bg, color: HIGH.fg, fontSize: 13, marginBottom: 16 }}
        >
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
          <span>{error}</span>
        </div>
      )}

      {(enabled === null || (enabled && !items && !error)) && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 48 }}>
          <Spinner />
        </div>
      )}

      {enabled && items && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {items.length === 0 ? (
            <div style={{ ...CARD, textAlign: 'center', padding: 32, color: SOFT }}>
              <ClipboardCheck size={22} aria-hidden style={{ margin: '0 auto 8px', color: 'var(--cc-sky-deep, #4E7BA6)' }} />
              {tab === 'pending_review' ? 'No closure notes waiting for review.' : 'Nothing here yet.'}
            </div>
          ) : (
            items.map((item) => <ClosureCard key={item.id} item={item} onReviewed={load} />)
          )}
        </div>
      )}
    </PageShell>
  );
}
