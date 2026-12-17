/**
 * CadenceRecommendationCard — post-call cadence monitoring.
 *
 * The reasoning model's recommendation is applied to the calendar
 * automatically when it holds strong conviction (autopilot confidence gate);
 * this card is the care team's monitoring surface, not an approval gate:
 *   • Applied changes show what was done (previous → new time) with two
 *     controls: Change time (pick a different slot) and Restore original
 *     timeline (revert the change).
 *   • Low-conviction recommendations are held for review and can be applied
 *     or dismissed from here — the protocol cadence stands until then.
 *
 * Renders nothing when the feature flag is off or there is no recent
 * recommendation, so it costs zero attention in the default posture.
 *
 * Styling: command-center brand tokens (Poppins, warm status colors, pills,
 * no changing-colored left strokes) per CLAUDE.md.
 */
import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Check, Eye } from 'lucide-react';
import {
  adjustCadenceRecommendation,
  decideCadenceRecommendation,
  getCadenceRecommendations,
  revertCadenceRecommendation,
  type CadenceRecommendation,
  type CadenceRecommendationValue,
} from '../../api';
import '../../lib/command-center/tokens.css';
import { ActionButton, CardHeader } from './primitives';

const REC_META: Record<
  CadenceRecommendationValue,
  { label: string; fg: string; bg: string }
> = {
  same_day: { label: 'Call again today', fg: '#D2553F', bg: '#FBE7E0' },
  next_day: { label: 'Call tomorrow', fg: '#D2553F', bg: '#FBE7E0' },
  in_2_days: { label: 'Call in 2 days', fg: '#D2553F', bg: '#FBE7E0' },
  in_3_days: { label: 'Call in 3 days', fg: '#D2553F', bg: '#FBE7E0' },
  push_1_day: { label: 'Push call by 1 day', fg: '#B57A43', bg: '#F8EADB' },
  push_2_days: { label: 'Push call by 2 days', fg: '#B57A43', bg: '#F8EADB' },
  push_3_days: { label: 'Push call by 3 days', fg: '#B57A43', bg: '#F8EADB' },
  schedule_call: { label: 'Schedule a follow-up call', fg: '#4E8C73', bg: '#E5F0EA' },
  keep_protocol: { label: 'Keep protocol cadence', fg: '#4E8C73', bg: '#E5F0EA' },
  add_recheck_tomorrow: { label: 'Add recheck call tomorrow', fg: '#D2553F', bg: '#FBE7E0' },
  add_med_change_safety: { label: 'Add med-change safety call (~day 7)', fg: '#B57A43', bg: '#F8EADB' },
  propose_tier_up: { label: 'Proposes moving up a tier', fg: '#4E7BA6', bg: '#E9F1F9' },
  propose_tier_down: { label: 'Proposes moving down a tier', fg: '#4E7BA6', bg: '#E9F1F9' },
};

const TIER_PROPOSALS: CadenceRecommendationValue[] = ['propose_tier_up', 'propose_tier_down'];

export function formatProposedTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Local datetime-input value (YYYY-MM-DDTHH:mm) for an ISO timestamp. */
function toDatetimeLocalValue(iso: string | null): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function CadenceRecommendationCard({
  patientId,
  flat,
  wrapper,
}: {
  patientId: string;
  /** Render as a titled section of a parent card instead of a card of its own. */
  flat?: boolean;
  /**
   * Wraps the rendered section (same idiom as ComprehensionCard). Because the
   * card renders nothing without a recent recommendation, the parent's divider
   * + padding must come from here — otherwise an empty padded band is left
   * behind at the bottom of the profile card.
   */
  wrapper?: (card: React.ReactNode) => React.ReactNode;
}) {
  const [recommendation, setRecommendation] = useState<CadenceRecommendation | null>(null);
  const [visible, setVisible] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<null | 'accept' | 'keep_protocol' | 'revert' | 'adjust'>(null);
  const [decided, setDecided] = useState<CadenceRecommendation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revertArmed, setRevertArmed] = useState(false);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustValue, setAdjustValue] = useState('');

  const load = useCallback(async () => {
    try {
      const { enabled, recommendations } = await getCadenceRecommendations(patientId);
      const current = recommendations
        .filter(
          (r) =>
            r.status === 'proposed' ||
            r.status === 'applied' ||
            r.status === 'accepted' ||
            r.status === 'reverted'
        )
        .reduce<CadenceRecommendation | null>((newest, item) => {
          if (!newest) return item;
          return new Date(item.createdAt).getTime() > new Date(newest.createdAt).getTime()
            ? item
            : newest;
        }, null);
      setRecommendation(current);
      setVisible(enabled && current != null);
    } catch {
      // Never let an experimental card break the profile — just hide it.
      setVisible(false);
    }
  }, [patientId]);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = useCallback(
    async (action: 'accept' | 'keep_protocol') => {
      if (!recommendation || busy) return;
      setBusy(action);
      setError(null);
      try {
        const { recommendation: updated } = await decideCadenceRecommendation(
          recommendation.id,
          action,
          note.trim() || undefined
        );
        setDecided(updated);
        setRecommendation(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to record decision');
      } finally {
        setBusy(null);
      }
    },
    [recommendation, busy, note]
  );

  const revert = useCallback(async () => {
    if (!recommendation || busy) return;
    if (recommendation.status !== 'applied' && recommendation.status !== 'accepted') return;
    setBusy('revert');
    setError(null);
    try {
      const { recommendation: updated } = await revertCadenceRecommendation(
        recommendation.id,
        note.trim() || undefined
      );
      setRecommendation(updated);
      setRevertArmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore the original timeline');
    } finally {
      setBusy(null);
    }
  }, [recommendation, busy, note]);

  const adjust = useCallback(async () => {
    if (!recommendation || busy || !adjustValue) return;
    const target = new Date(adjustValue);
    if (Number.isNaN(target.getTime())) {
      setError('Pick a valid date and time');
      return;
    }
    setBusy('adjust');
    setError(null);
    try {
      const { recommendation: updated } = await adjustCadenceRecommendation(
        recommendation.id,
        target.toISOString()
      );
      setRecommendation(updated);
      setAdjustOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change the call time');
    } finally {
      setBusy(null);
    }
  }, [recommendation, busy, adjustValue]);

  if (!visible && !decided) return null;

  const frame = (body: React.ReactNode) => {
    const node = flat ? (
      <div>
        <CardHeader
          icon={<CalendarClock size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
          title="Cadence recommendation"
          className="mb-4"
        />
        {body}
      </div>
    ) : (
      <div className="cc-card mb-4 p-5">{body}</div>
    );
    return wrapper ? wrapper(node) : node;
  };

  if (decided) {
    const accepted = decided.status === 'accepted';
    const appliedAt = formatProposedTime(decided.appliedScheduledAt);
    return frame(
      <div className="flex items-center gap-3">
        <span
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
          style={{ background: '#E5F0EA', color: '#4E8C73' }}
        >
          <Check size={16} />
        </span>
        <div className="text-sm" style={{ color: 'var(--cc-ink)' }}>
          {accepted
            ? appliedAt
              ? `Applied: next call moved to ${appliedAt}.`
              : 'Acknowledged. Protocol cadence stands.'
            : 'Dismissed. Protocol cadence stands.'}
        </div>
      </div>
    );
  }

  if (!recommendation) return null;

  const meta = REC_META[recommendation.recommendation] ?? REC_META.keep_protocol;
  const confidence = recommendation.confidence
    ? Math.round(Number(recommendation.confidence) * 100)
    : null;

  if (recommendation.status === 'applied' || recommendation.status === 'accepted') {
    const autoApplied = recommendation.status === 'applied';
    const created = recommendation.appliedAction === 'created';
    const previousAt = formatProposedTime(recommendation.previousScheduledAt ?? null);
    const appliedAt = formatProposedTime(
      recommendation.appliedScheduledAt ?? recommendation.appliedAt ?? null
    );
    return frame(
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px] font-semibold"
            style={{ background: '#E5F0EA', color: '#4E8C73' }}
          >
            <Check size={13} />
            {autoApplied ? 'Auto-applied' : 'Applied by care team'}
          </span>
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px] font-semibold"
            style={{ background: meta.bg, color: meta.fg }}
          >
            <CalendarClock size={13} />
            {meta.label}
          </span>
          {confidence != null && (
            <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              conviction {confidence}%
            </span>
          )}
        </div>

        {(previousAt || appliedAt) && (
          <div className="cc-mono mt-3 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
            {created ? (
              <>
                Added a call at{' '}
                <strong style={{ color: 'var(--cc-ink)' }}>{appliedAt ?? 'Not scheduled'}</strong>
              </>
            ) : (
              <>
                {previousAt ?? 'Not scheduled'} →{' '}
                <strong style={{ color: 'var(--cc-ink)' }}>{appliedAt ?? 'Not scheduled'}</strong>
              </>
            )}
          </div>
        )}

        <p className="mt-3 text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>
          {recommendation.rationale}
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {!adjustOpen && !revertArmed && (
            <>
              <ActionButton
                disabled={busy != null}
                onClick={() => {
                  setAdjustValue(
                    toDatetimeLocalValue(
                      recommendation.appliedScheduledAt ?? recommendation.appliedAt ?? null
                    )
                  );
                  setAdjustOpen(true);
                }}
              >
                Change time
              </ActionButton>
              <ActionButton disabled={busy != null} onClick={() => setRevertArmed(true)}>
                {created ? 'Remove added call' : 'Restore original timeline'}
              </ActionButton>
            </>
          )}

          {adjustOpen && (
            <>
              <input
                type="datetime-local"
                value={adjustValue}
                onChange={(e) => setAdjustValue(e.target.value)}
                className="rounded-xl px-3 py-2.5 text-sm"
                style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              />
              {/* Sky, not slate: the page's one slate primary is "Call with Heather". */}
              <button type="button" className="cc-btn cc-btn--sky" disabled={busy != null} onClick={() => void adjust()}>
                {busy === 'adjust' ? 'Saving…' : 'Save new time'}
              </button>
              <ActionButton disabled={busy != null} onClick={() => setAdjustOpen(false)}>
                Cancel
              </ActionButton>
            </>
          )}

          {revertArmed && (
            <>
              <ActionButton variant="danger" disabled={busy != null} onClick={() => void revert()}>
                {busy === 'revert'
                  ? 'Restoring…'
                  : created
                    ? 'Confirm: remove call'
                    : 'Confirm: restore original'}
              </ActionButton>
              <ActionButton disabled={busy != null} onClick={() => setRevertArmed(false)}>
                Cancel
              </ActionButton>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Optional note…"
                className="min-w-[200px] flex-1 rounded-xl px-3 py-2.5 text-sm"
                style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              />
            </>
          )}
        </div>
        {error && <div className="mt-2 text-[13px] font-semibold" style={{ color: '#D2553F' }}>{error}</div>}
      </div>
    );
  }

  if (recommendation.status === 'reverted') {
    return frame(
      <div>
        <span
          className="inline-flex rounded-full px-3 py-1 text-[13px] font-semibold"
          style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}
        >
          Original timeline restored
        </span>
        {recommendation.revertNote && (
          <p className="mt-3 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
            {recommendation.revertNote}
          </p>
        )}
      </div>
    );
  }

  // status === 'proposed' — held for review (below the auto-apply conviction
  // bar, a tier proposal, or autopilot off). The protocol cadence stands.
  const proposedAt = formatProposedTime(recommendation.proposedScheduledAt);
  const keySignals = Array.isArray(recommendation.keySignals)
    ? recommendation.keySignals.slice(0, 4)
    : [];
  const isKeep = recommendation.recommendation === 'keep_protocol';
  const isTierProposal = TIER_PROPOSALS.includes(recommendation.recommendation);
  const canApply = !isKeep && !isTierProposal;

  return frame(
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px] font-semibold"
          style={{ background: meta.bg, color: meta.fg }}
        >
          <CalendarClock size={13} />
          {meta.label}
        </span>
        {confidence != null && (
          <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
            conviction {confidence}%
          </span>
        )}
        <span
          className="ml-auto inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium"
          style={{ background: 'var(--cc-card)', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line-strong)' }}
          title="Strong-conviction recommendations are applied automatically. This one was held for care-team review; the protocol schedule stands unless you apply it."
        >
          <Eye size={12} />
          Held for review, not auto-applied
        </span>
      </div>

      <p className="mt-3 text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>
        {recommendation.rationale}
      </p>

      {keySignals.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {keySignals.map((signal) => (
            <span
              key={signal}
              className="rounded-full px-2.5 py-0.5 text-[13px]"
              style={{ background: 'var(--cc-card)', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line-strong)' }}
            >
              {signal}
            </span>
          ))}
        </div>
      )}

      {canApply && proposedAt && (
        <div className="mt-3 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          Applying moves the next scheduled call to{' '}
          <strong style={{ color: 'var(--cc-ink)' }}>{proposedAt}</strong>.
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {canApply ? (
          <>
            <button type="button" className="cc-btn cc-btn--sky" disabled={busy != null} onClick={() => void decide('accept')}>
              {busy === 'accept' ? 'Applying…' : 'Apply'}
            </button>
            <ActionButton disabled={busy != null} onClick={() => void decide('keep_protocol')}>
              {busy === 'keep_protocol' ? 'Recording…' : 'Dismiss: keep protocol'}
            </ActionButton>
          </>
        ) : (
          // keep_protocol → agreeing is an accept (no calendar change); tier
          // proposals are acknowledged without a calendar action.
          <button
            type="button"
            className="cc-btn cc-btn--sky"
            disabled={busy != null}
            onClick={() => void decide(isKeep ? 'accept' : 'keep_protocol')}
          >
            {busy != null ? 'Recording…' : 'Acknowledge'}
          </button>
        )}
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Optional note…"
          className="min-w-[200px] flex-1 rounded-xl px-3 py-2.5 text-sm"
          style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
        />
      </div>

      {error && (
        <div className="mt-2 text-[13px] font-semibold" style={{ color: '#D2553F' }}>
          {error}
        </div>
      )}
    </div>
  );
}
