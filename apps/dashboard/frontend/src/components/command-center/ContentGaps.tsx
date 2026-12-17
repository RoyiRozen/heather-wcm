/**
 * Content gaps — questions ED patients asked that Heather could not answer
 * from approved sources (FEATURE_ED_KNOWLEDGE_BANK).
 *
 * Brock and the ED clinicians read these and write the approved answer.
 * Admins and ED-department users can see the page; only admins can change a
 * gap's status or save an answer (the API enforces both). The CSV export is
 * de-identified: no patient ids, one row per gap.
 *
 * Route: /clinician-dashboard/content-gaps. Brand rules: Poppins via the
 * command-center tokens, warm status pills, no colored left strokes.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, BookOpenCheck, Download, MessageCircleQuestion } from 'lucide-react';
import {
  downloadContentGapsCsv,
  fetchContentGaps,
  fetchContentGapsStatus,
  updateContentGap,
  type ContentGapExample,
  type ContentGapStatus,
  type ContentGapsResponse,
} from '../../api/ed-content-gaps';
import { PageHeader, PageShell, Spinner } from './primitives';
import '../../lib/command-center/tokens.css';

/** Warm brand accents — never saturated traffic-light colors. */
const HIGH = { bg: '#FBE7E0', fg: '#D2553F' };
const WATCH = { bg: '#F8EADB', fg: '#B57A43' };
const STABLE = { bg: '#E5F0EA', fg: '#4E8C73' };
const NEUTRAL = { bg: '#EAF2FA', fg: '#4E7BA6' };

const OUTCOME_LABEL: Record<string, { label: string; tone: { bg: string; fg: string } }> = {
  content_gap: { label: 'Not in sources', tone: WATCH },
  interaction_deferred: { label: 'Drug interaction (pharmacist)', tone: HIGH },
};

const STATUS_LABEL: Record<ContentGapStatus, { label: string; tone: { bg: string; fg: string } }> = {
  open: { label: 'Open', tone: WATCH },
  answered: { label: 'Answered', tone: STABLE },
  dismissed: { label: 'Dismissed', tone: NEUTRAL },
};

const WINDOWS = [
  { key: '30', label: 'Last 30 days', days: 30 },
  { key: '90', label: 'Last 90 days', days: 90 },
  { key: 'all', label: 'All time', days: null },
] as const;

type WindowKey = (typeof WINDOWS)[number]['key'];

function sinceFor(key: WindowKey): string | undefined {
  const days = WINDOWS.find((w) => w.key === key)?.days;
  return days ? new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString() : undefined;
}

const CARD: React.CSSProperties = {
  borderRadius: 14,
  border: '1px solid var(--cc-line, #E6E1DC)',
  background: '#fff',
  padding: 16,
};

function Pill({ label, tone }: { label: string; tone: { bg: string; fg: string } }) {
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 9px',
        borderRadius: 999,
        background: tone.bg,
        color: tone.fg,
        fontSize: 11,
        fontWeight: 600,
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </span>
  );
}

function Stat({ value, label, color }: { value: number; label: string; color?: string }) {
  return (
    <div style={{ ...CARD, flex: '1 1 140px', minWidth: 0 }}>
      <div style={{ fontSize: 26, fontWeight: 600, color: color ?? 'var(--cc-ink)', lineHeight: 1.1 }}>
        {value.toLocaleString()}
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--cc-ink-soft, #7A7370)', marginTop: 4 }}>{label}</div>
    </div>
  );
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function GapRow({
  example,
  fieldKey,
  canEdit,
  onSaved,
}: {
  example: ContentGapExample;
  /** Unique per rendered row: one gap can appear under several conditions. */
  fieldKey: string;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const status: ContentGapStatus = example.gapStatus ?? 'open';
  const outcome = OUTCOME_LABEL[example.outcome] ?? { label: example.outcome, tone: NEUTRAL };
  const [draftStatus, setDraftStatus] = useState<ContentGapStatus>(status);
  const [answer, setAnswer] = useState(example.approvedAnswer ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraftStatus(example.gapStatus ?? 'open');
    setAnswer(example.approvedAnswer ?? '');
  }, [example.gapStatus, example.approvedAnswer]);

  const dirty = draftStatus !== status || answer.trim() !== (example.approvedAnswer ?? '');

  const save = async () => {
    setError(null);
    if (draftStatus === 'answered' && !answer.trim()) {
      setError('Write the approved answer before marking this answered.');
      return;
    }
    setSaving(true);
    try {
      await updateContentGap(example.id, {
        gapStatus: draftStatus,
        approvedAnswer: answer.trim() ? answer.trim() : null,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <li
      style={{
        listStyle: 'none',
        padding: '12px 0',
        borderTop: '1px solid var(--cc-line, #E6E1DC)',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 8 }}>
        <p style={{ flex: '1 1 260px', minWidth: 0, margin: 0, fontSize: 14, lineHeight: 1.5, color: 'var(--cc-ink)' }}>
          &ldquo;{example.questionText}&rdquo;
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <Pill {...outcome} />
          <Pill {...STATUS_LABEL[status]} />
          <span style={{ fontSize: 12, color: 'var(--cc-ink-soft, #7A7370)' }}>{formatDate(example.createdAt)}</span>
        </div>
      </div>

      {!canEdit && example.approvedAnswer && (
        <p style={{ margin: '8px 0 0', fontSize: 13, lineHeight: 1.5, color: 'var(--cc-ink-soft, #7A7370)' }}>
          <strong style={{ color: 'var(--cc-ink)' }}>Approved answer:</strong> {example.approvedAnswer}
          {example.approvedBy ? `, ${example.approvedBy}` : ''}
        </p>
      )}

      {canEdit && (
        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--cc-ink-soft, #7A7370)' }} htmlFor={`answer-${fieldKey}`}>
            Approved answer
          </label>
          <textarea
            id={`answer-${fieldKey}`}
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            rows={3}
            maxLength={4000}
            placeholder="The answer Heather may give, in plain language."
            style={{
              width: '100%',
              borderRadius: 10,
              border: '1px solid var(--cc-line, #E6E1DC)',
              padding: '8px 10px',
              fontSize: 13.5,
              fontFamily: 'inherit',
              lineHeight: 1.5,
              resize: 'vertical',
            }}
          />
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <label style={{ fontSize: 12.5, color: 'var(--cc-ink-soft, #7A7370)' }} htmlFor={`status-${fieldKey}`}>
              Status
            </label>
            <select
              id={`status-${fieldKey}`}
              value={draftStatus}
              onChange={(e) => setDraftStatus(e.target.value as ContentGapStatus)}
              style={{
                borderRadius: 10,
                border: '1px solid var(--cc-line, #E6E1DC)',
                padding: '5px 8px',
                fontSize: 13,
                fontFamily: 'inherit',
                background: '#fff',
              }}
            >
              <option value="open">Open</option>
              <option value="answered">Answered</option>
              <option value="dismissed">Dismissed</option>
            </select>
            <button type="button" className="cc-btn cc-btn--primary" disabled={!dirty || saving} onClick={save}>
              {saving ? 'Saving…' : 'Save'}
            </button>
            {example.approvedBy && (
              <span style={{ fontSize: 12, color: 'var(--cc-ink-soft, #7A7370)' }}>Approved by {example.approvedBy}</span>
            )}
          </div>
          {error && (
            <p role="alert" style={{ margin: 0, fontSize: 12.5, color: HIGH.fg }}>
              {error}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

export default function ContentGaps() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [windowKey, setWindowKey] = useState<WindowKey>('90');
  const [data, setData] = useState<ContentGapsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const load = useCallback(async () => {
    try {
      setError(null);
      setData(await fetchContentGaps({ since: sinceFor(windowKey) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load content gaps');
    }
  }, [windowKey]);

  useEffect(() => {
    let cancelled = false;
    fetchContentGapsStatus()
      .then((status) => {
        if (cancelled) return;
        setEnabled(Boolean(status.enabled));
        setCanEdit(Boolean(status.canEdit));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load]);

  const download = async () => {
    setDownloading(true);
    try {
      await downloadContentGapsCsv({ since: sinceFor(windowKey) });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setDownloading(false);
    }
  };

  const deferred = data?.outcomeCounts?.interaction_deferred ?? 0;
  const notInSources = data?.outcomeCounts?.content_gap ?? 0;

  return (
    <PageShell>
      <PageHeader
        eyebrow="Clinician Dashboard · ED knowledge bank"
        title="Content gaps"
        sub="Questions ED patients asked that Heather could not answer from approved sources. Write the approved answer so she can next time."
        actions={
          enabled ? (
            <>
              <select
                aria-label="Time window"
                value={windowKey}
                onChange={(e) => setWindowKey(e.target.value as WindowKey)}
                className="cc-btn"
              >
                {WINDOWS.map((w) => (
                  <option key={w.key} value={w.key}>
                    {w.label}
                  </option>
                ))}
              </select>
              <button type="button" className="cc-btn" onClick={download} disabled={downloading}>
                <Download size={14} aria-hidden /> {downloading ? 'Preparing…' : 'Download CSV'}
              </button>
            </>
          ) : undefined
        }
      />

      {enabled === false && (
        <p style={{ fontSize: 14, color: 'var(--cc-ink-soft, #7A7370)' }}>Content gaps are not available.</p>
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
            background: HIGH.bg,
            color: HIGH.fg,
            fontSize: 13,
            lineHeight: 1.55,
            marginBottom: 16,
          }}
        >
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
          <span>{error}</span>
        </div>
      )}

      {(enabled === null || (enabled && !data && !error)) && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 48 }}>
          <Spinner />
        </div>
      )}

      {enabled && data && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <Stat value={data.total} label="Unanswered questions" />
            <Stat value={data.openTotal} label="Still open" color={data.openTotal > 0 ? WATCH.fg : undefined} />
            <Stat value={notInSources} label="Not in sources" />
            <Stat value={deferred} label="Drug interaction (pharmacist)" color={deferred > 0 ? HIGH.fg : undefined} />
          </div>

          {data.groups.length === 0 ? (
            <div style={{ ...CARD, textAlign: 'center', padding: 32, color: 'var(--cc-ink-soft, #7A7370)' }}>
              <BookOpenCheck size={22} aria-hidden style={{ margin: '0 auto 8px', color: 'var(--cc-sky-deep, #4E7BA6)' }} />
              No unanswered questions in this window.
            </div>
          ) : (
            data.groups.map((group) => (
              <section key={group.condition} style={CARD}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <MessageCircleQuestion size={16} aria-hidden style={{ color: 'var(--cc-sky-deep, #4E7BA6)' }} />
                  <h3 className="cc-display" style={{ flex: '1 1 auto', minWidth: 0, margin: 0, fontSize: 16, fontWeight: 600 }}>
                    {group.conditionName}
                  </h3>
                  <span style={{ fontSize: 13, color: 'var(--cc-ink-soft, #7A7370)' }}>
                    {group.count} question{group.count === 1 ? '' : 's'}
                  </span>
                  {group.openCount > 0 && <Pill label={`${group.openCount} open`} tone={WATCH} />}
                </div>
                {group.examples.length < group.count && (
                  <p style={{ margin: '0 0 4px', fontSize: 12, color: 'var(--cc-ink-soft, #7A7370)' }}>
                    Showing the {group.examples.length} most recent. The CSV has every one.
                  </p>
                )}
                <ul style={{ margin: 0, padding: 0 }}>
                  {group.examples.map((example) => (
                    <GapRow
                      key={`${group.condition}-${example.id}`}
                      fieldKey={`${group.condition}-${example.id}`}
                      example={example} canEdit={canEdit} onSaved={load} />
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>
      )}
    </PageShell>
  );
}
