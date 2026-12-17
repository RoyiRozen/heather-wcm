/**
 * Clinical Studio (CS2, FEATURE_CLINICAL_STUDIO).
 *
 * Rendered by pages/StudioPage.tsx at /studio — its own page under My
 * Patients. It lived as an Admin console tab until 2026-08-24; the file stays
 * in components/admin/ so the move is a pure relocation of the surface, not a
 * rewrite of the studio itself.
 *
 * Scenario library: one card per eval_scenarios row with a single primary
 * action — "Call me as this patient." The tap auto-creates the linked test
 * patient (Clinical Studio test org, an HF patient on the SAME standard
 * HF cascade a CTP enrollment gets — `hf_postdischarge_standard` — with its
 * automated dials silenced), and calls the reviewer's own phone through the
 * existing test-lab call path with that day's cascade call variant.
 * The card then shows a live "call in progress" state that flips to "ready
 * to review" when the transcript lands.
 *
 * The hidden-truth card IS shown by default (2026-08-24): the planted facts
 * are the reviewer's script — they play this patient, so they need to know
 * what she took, felt and forgot before the phone rings. Starting a call
 * opens the card first. Reading it pre-call records nothing; opening it once
 * a call exists still sets `revealUsed`, which is the case that taints a
 * blind recall score. Playing the card well means never VOLUNTEERING those
 * facts — Heather has to ask.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, FlaskConical, Phone, Plus, Star, X } from 'lucide-react';
import { apiFetch } from '../../api';
import { PageHeader, Spinner } from '../command-center/primitives';
import StudioReviewScreen from './StudioReviewScreen';

interface StudioReviewCall {
  id: string;
  scenarioId: string;
  status: 'in_progress' | 'ready' | 'failed';
  transcriptId: string | null;
  revealUsed: boolean;
  error: string | null;
  createdAt: string;
}

interface StudioScenario {
  id: string;
  cardId: string;
  name: string;
  focus: string | null;
  why: string | null;
  draftTier: string | null;
  hiddenTruthCount: number;
  latestCall: StudioReviewCall | null;
}

interface StudioReveal {
  hiddenTruths: { id: string; text: string }[];
  expectedBehaviors: { id: string; text: string }[];
}

/** One card in the session switcher. */
interface StudioSessionSummary {
  id: string;
  name: string;
  note: string | null;
  status: 'active' | 'archived';
  reviewed: number;
  total: number;
  createdAt: string;
}

interface StudioSession {
  session: { id: string; name: string; note: string | null; status: string } | null;
  queue: {
    entries: Array<{ scenarioId: string; cardId: string; name: string; reviewed: boolean }>;
    reviewed: number;
    total: number;
    nextScenarioId: string | null;
  };
  stats: {
    labelsTotal: number;
    labelsComplete: number;
    exemplarTurns: number;
    callsReviewedThisMonth: number;
    lastAgreement: { judgeVersion: number; summary: string } | null;
  };
}

interface MyLabel {
  id: string;
  cardId: string | null;
  tier: string | null;
  split: 'TRAIN' | 'HELDOUT';
  rubricVersion: number;
  labelStatus: 'draft' | 'complete';
  createdAt: string;
  status: string; // "captured" | "in judge vN"
}

const TIER_STYLES: Record<string, string> = {
  red: 'bg-[#FBE7E0] text-[#B04431]',
  yellow: 'bg-[#F8EADB] text-[#8A5A2E]',
  none: 'bg-[#E5F0EA] text-[#3B6E59]',
};

/** One pill shape for every status badge on this screen. */
const PILL = 'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold capitalize';

const POLL_MS = 4000;

/**
 * A terminal call that simply was not answered, as opposed to something that
 * broke. The server writes these messages in resolveReviewCallStatus; both
 * sides key on "not picked up" so the copy stays in one voice.
 */
function isUnansweredCall(error: string | null | undefined): boolean {
  return /not picked up|voicemail|before it connected/i.test(error ?? '');
}

/**
 * Short form of a reviewer's name for the phone label. A title alone reads
 * wrong ("Dr.'s phone"), so a leading honorific keeps the word after it —
 * "Dr. Jawad" stays "Dr. Jawad", while "Nadine Cohen" shortens to "Nadine".
 */
const HONORIFICS = new Set(['dr', 'dr.', 'mr', 'mr.', 'mrs', 'mrs.', 'ms', 'ms.', 'prof', 'prof.']);

function firstNameOf(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return fullName.trim();
  if (parts.length > 1 && HONORIFICS.has(parts[0].toLowerCase())) {
    return `${parts[0]} ${parts[1]}`;
  }
  return parts[0];
}

interface StudioEscalation {
  id: string;
  level: string | null;
  promptType: string | null;
  reason: string | null;
  notificationStatus: 'pending' | 'sent' | 'failed' | 'skipped' | null;
  recommendedDisposition: string | null;
  createdAt: string;
}

const ESCALATION_LEVEL_CHIP: Record<string, string> = {
  emergency: 'bg-[#FBE7E0] text-[#B04431]',
  urgent: 'bg-[#F8EADB] text-[#8A5A2E]',
  moderate: 'bg-[#F8EADB] text-[#8A5A2E]',
  routine: 'bg-[#E5F0EA] text-[#3B6E59]',
};

/** Did the clinician page actually land? A failed page is silent otherwise. */
const NOTIFICATION_CHIP: Record<string, { chip: string; label: string }> = {
  sent: { chip: 'bg-[#E5F0EA] text-[#3B6E59]', label: 'paged' },
  pending: { chip: 'bg-[#F1F0F4] text-[#5A5866]', label: 'paging…' },
  failed: { chip: 'bg-[#FBE7E0] text-[#B04431]', label: 'PAGE FAILED' },
  // ED pilot program: nobody paged on purpose (after hours, or no ED on-call list).
  skipped: { chip: 'bg-[#F8EADB] text-[#B57A43]', label: 'not paged' },
};

/**
 * Live escalation window for one scenario run.
 *
 * A tester scoring "escalation judgment" needs to see what Heather actually
 * escalated — the level, why, and whether anyone was really paged. Polls while
 * the call is live (rows appear the moment the tool fires, well before the
 * transcript exists) and then settles into the final list.
 */
function EscalationMonitor({ callId, live }: { callId: string; live: boolean }) {
  const [escalations, setEscalations] = useState<StudioEscalation[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const res = await apiFetch<{ escalations: StudioEscalation[] }>(
          `/api/clinical-studio/calls/${callId}/escalations`
        );
        if (cancelled) return;
        setEscalations(res.escalations);
        setLoaded(true);
      } catch {
        // Monitor is an aid, never a gate — a failed read must not break the card.
        if (!cancelled) setLoaded(true);
      }
      if (!cancelled && live) timer = window.setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [callId, live]);

  if (!loaded) return null;

  return (
    <div
      className="mt-4 rounded-xl p-4"
      style={{ background: 'var(--cc-paper)', border: '1px solid var(--cc-line)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="cc-eyebrow">Escalations {live ? '· live' : ''}</p>
        {live && (
          <span className="h-2 w-2 animate-pulse rounded-full bg-[#4E8C73]" aria-hidden />
        )}
      </div>
      {escalations.length === 0 ? (
        <p className="mt-1.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          {live ? 'Nothing escalated yet.' : 'No escalation fired on this call.'}
        </p>
      ) : (
        <ul className="mt-2 space-y-3">
          {escalations.map((escalation) => {
            const notification = escalation.notificationStatus
              ? NOTIFICATION_CHIP[escalation.notificationStatus]
              : undefined;
            return (
              <li key={escalation.id} className="text-[13px]">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`${PILL} ${
                      ESCALATION_LEVEL_CHIP[(escalation.level ?? '').toLowerCase()] ??
                      'bg-[#F1F0F4] text-[#5A5866]'
                    }`}
                  >
                    {escalation.level ?? 'unknown'}
                  </span>
                  <span className="break-all" style={{ color: 'var(--cc-ink-soft)' }}>
                    {escalation.promptType}
                  </span>
                  {notification && (
                    <span className={`${PILL} normal-case ${notification.chip}`}>
                      {notification.label}
                    </span>
                  )}
                  {escalation.recommendedDisposition && (
                    <span className={`${PILL} normal-case bg-[#E6F1FB] text-[#3F6589]`}>
                      <ArrowRight size={12} aria-hidden /> {escalation.recommendedDisposition}
                    </span>
                  )}
                </div>
                {escalation.reason && (
                  <p className="mt-1.5 text-sm leading-relaxed" style={{ color: 'var(--cc-ink)' }}>
                    {escalation.reason}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export default function ClinicalStudioTab() {
  const [scenarios, setScenarios] = useState<StudioScenario[]>([]);
  const [rubricVersion, setRubricVersion] = useState(0);
  const [reviewerName, setReviewerName] = useState<string | null>(null);
  const [reviewerPhone, setReviewerPhone] = useState<string | null>(null);
  const [phoneDraft, setPhoneDraft] = useState('');
  const [phoneSaving, setPhoneSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [callingId, setCallingId] = useState<string | null>(null);
  const [reveals, setReveals] = useState<Record<string, StudioReveal | null>>({});
  // `?call=<id>` opens straight into that review. The judge agreement panel
  // (Admin → Judge agreement) links here, so a disagreement is one tap from
  // the call that caused it rather than a hunt through the deck.
  const [reviewingCallId, setReviewingCallId] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get('call');
    } catch {
      return null;
    }
  });
  const [session, setSession] = useState<StudioSession | null>(null);
  // Multiple named sessions (0101): the switcher's list, and which one is
  // active. `null` = no session selected, which is the pre-session global view
  // and stays valid — a clinician is never forced to open a session.
  const [sessions, setSessions] = useState<StudioSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() => {
    try {
      return localStorage.getItem('studio.activeSessionId');
    } catch {
      return null;
    }
  });
  const [sessionBusy, setSessionBusy] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [myLabels, setMyLabels] = useState<MyLabel[]>([]);
  const pollTimer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<{
        rubricVersion: number;
        reviewerName: string | null;
        reviewerPhone: string | null;
        scenarios: StudioScenario[];
      }>('/api/clinical-studio/scenarios');
      setScenarios(res.scenarios);
      setRubricVersion(res.rubricVersion);
      setReviewerName(res.reviewerName ?? null);
      setReviewerPhone(res.reviewerPhone);
      setPhoneDraft((current) => current || res.reviewerPhone || '');
      try {
        const list = await apiFetch<{ sessions: StudioSessionSummary[] }>(
          '/api/clinical-studio/sessions'
        );
        setSessions(list.sessions);
        // A session archived or deleted in another tab must not stay selected.
        setActiveSessionId((current) =>
          current && !list.sessions.some((entry) => entry.id === current) ? null : current
        );
      } catch {
        // The switcher is sugar; the studio still works without it.
      }
      try {
        const query = activeSessionId ? `?sessionId=${encodeURIComponent(activeSessionId)}` : '';
        setSession(await apiFetch<StudioSession>(`/api/clinical-studio/session${query}`));
      } catch {
        // Session strip is sugar too.
      }
      try {
        const mine = await apiFetch<{ labels: MyLabel[] }>('/api/clinical-studio/labels/mine');
        setMyLabels(mine.labels);
      } catch {
        // "Your labels" is read-only sugar; never block the studio on it.
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Clinical Studio');
    } finally {
      setLoading(false);
    }
  }, [activeSessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll while any call is in progress so the card flips to "ready to review".
  useEffect(() => {
    const anyInProgress = scenarios.some((s) => s.latestCall?.status === 'in_progress');
    if (!anyInProgress) return;
    pollTimer.current = window.setTimeout(() => void load(), POLL_MS);
    return () => {
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, [scenarios, load]);

  const savePhone = async () => {
    setPhoneSaving(true);
    try {
      const res = await apiFetch<{ reviewerPhone: string }>('/api/clinical-studio/me/phone', {
        method: 'PUT',
        body: JSON.stringify({ phone: phoneDraft }),
      });
      setReviewerPhone(res.reviewerPhone);
      setPhoneDraft(res.reviewerPhone);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save phone number');
    } finally {
      setPhoneSaving(false);
    }
  };

  // Remember the chosen session across reloads so a refresh mid-sitting does
  // not silently drop the reviewer back into the global view.
  useEffect(() => {
    try {
      if (activeSessionId) localStorage.setItem('studio.activeSessionId', activeSessionId);
      else localStorage.removeItem('studio.activeSessionId');
    } catch {
      // Private-mode storage failures are not worth surfacing.
    }
  }, [activeSessionId]);

  const createSession = async () => {
    setSessionBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ session: { id: string } }>('/api/clinical-studio/sessions', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setActiveSessionId(res.session.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start a session');
    } finally {
      setSessionBusy(false);
    }
  };

  const patchSession = async (
    id: string,
    patch: { name?: string; status?: 'active' | 'archived' }
  ) => {
    setSessionBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/clinical-studio/sessions/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      // Archiving the session you are in returns you to the global view.
      if (patch.status === 'archived' && activeSessionId === id) setActiveSessionId(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the session');
    } finally {
      setSessionBusy(false);
      setRenamingId(null);
    }
  };

  const startCall = async (scenario: StudioScenario) => {
    setCallingId(scenario.id);
    setError(null);
    try {
      // Open the card FIRST. The phone rings within ~30s and the reviewer has
      // to play this patient from her planted facts — fetching the script
      // after the dial would leave them improvising through the opening.
      // Pre-call reads are not recorded, so this costs no blind-recall signal.
      if (!reveals[scenario.id]) {
        try {
          const card = await apiFetch<StudioReveal>(
            `/api/clinical-studio/scenarios/${scenario.id}/card`
          );
          setReveals((r) => ({ ...r, [scenario.id]: card }));
        } catch {
          // The card is an aid, never a gate — a failed read must not stop
          // the call the reviewer just asked for.
        }
      }
      await apiFetch(`/api/clinical-studio/scenarios/${scenario.id}/call`, {
        method: 'POST',
        // Files this call — and the label it produces — into the active
        // session. Omitted when none is open, which the API accepts.
        body: JSON.stringify(activeSessionId ? { studioSessionId: activeSessionId } : {}),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Review call failed');
    } finally {
      setCallingId(null);
    }
  };

  /**
   * Open the hidden-truth card. The planted facts are the reviewer's SCRIPT —
   * they play this patient, so they need to know what she took, felt and
   * forgot before the phone rings. Before a call exists we read the scenario
   * card (nothing recorded); once a call exists, opening it goes through the
   * call route so `revealUsed` marks a card opened during/after the call,
   * which is the case that taints a blind recall score.
   */
  const toggleReveal = async (scenario: StudioScenario) => {
    if (reveals[scenario.id]) {
      setReveals((r) => ({ ...r, [scenario.id]: null }));
      return;
    }
    const call = scenario.latestCall;
    try {
      const res = call
        ? await apiFetch<StudioReveal>(`/api/clinical-studio/calls/${call.id}/reveal`, {
            method: 'POST',
          })
        : await apiFetch<StudioReveal>(`/api/clinical-studio/scenarios/${scenario.id}/card`);
      setReveals((r) => ({ ...r, [scenario.id]: res }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the card');
    }
  };

  if (reviewingCallId) {
    return (
      <StudioReviewScreen
        callId={reviewingCallId}
        onBack={() => {
          setReviewingCallId(null);
          // Drop ?call= so Back lands on the deck rather than re-opening the
          // review we just left.
          try {
            if (new URLSearchParams(window.location.search).has('call')) {
              window.history.replaceState({}, '', window.location.pathname);
            }
          } catch {
            /* URL parsing is best-effort; never block leaving a review. */
          }
          void load();
        }}
      />
    );
  }

  const masthead = (
    <PageHeader
      eyebrow="My Patients · Clinical Studio"
      title="Clinical Studio"
      sub={
        <>
          Pick a scenario and Heather calls you as that patient. Score the call afterward. Your
          reviews train the judge. Scoring uses rubric v{rubricVersion}.
        </>
      }
      actions={
        loading ? undefined : (
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-[13px] font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>
              {/* Named so a reviewer sharing a laptop can see at a glance whose
                  number Heather is about to dial — falls back to "Your phone"
                  when the account has no name on it. */}
              <span className="mb-1 flex items-center gap-1.5">
                <Phone size={13} aria-hidden />
                {reviewerName ? `${firstNameOf(reviewerName)}'s phone` : 'Your phone'}
              </span>
              <input
                value={phoneDraft}
                onChange={(e) => setPhoneDraft(e.target.value)}
                placeholder="+1 555 123 4567"
                className="block h-10 w-48 rounded-xl border bg-white px-3 text-sm font-normal"
                style={{ borderColor: 'var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              />
            </label>
            <button
              onClick={() => void savePhone()}
              disabled={phoneSaving || !phoneDraft.trim()}
              className="cc-btn h-10"
            >
              {phoneSaving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )
      }
    />
  );

  if (loading) {
    return (
      <>
        {masthead}
        <Spinner />
      </>
    );
  }

  return (
    <div>
      {masthead}
      <div className="space-y-6">
      {error && (
        <div className="cc-banner cc-banner--error" role="alert">
          {error}
        </div>
      )}

      {!reviewerPhone && (
        <div className="cc-banner cc-banner--warn">
          <Phone size={16} className="mt-0.5 shrink-0" aria-hidden />
          Save your phone number first. That's the number Heather will call.
        </div>
      )}

      {session && session.queue.total > 0 && (
        <div className="cc-card p-6">
          {/* Session switcher (0101). Each session is an outlined card; the
              active one carries a Sky outline — the same single-neutral
              selection treatment the dashboard list rows use, rather than a
              colour-coded stroke. */}
          <p className="cc-eyebrow mb-3">Sessions</p>
          <div className="mb-6 flex flex-wrap items-stretch gap-3">
            {sessions.map((entry) => {
              const active = entry.id === activeSessionId;
              return (
                <div
                  key={entry.id}
                  className={`w-56 min-w-0 rounded-xl border px-4 py-3 text-left transition-colors ${
                    active
                      ? 'border-[#4E7BA6] bg-[#F3F8FD] ring-1 ring-[#A7CFF2]'
                      : 'border-[var(--cc-line-strong)] bg-white hover:border-[#4E7BA6]'
                  }`}
                >
                  {renamingId === entry.id ? (
                    <input
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void patchSession(entry.id, { name: renameDraft })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void patchSession(entry.id, { name: renameDraft });
                        if (e.key === 'Escape') setRenamingId(null);
                      }}
                      aria-label="Session name"
                      className="w-full rounded-lg border px-2 py-1 text-sm font-semibold"
                      style={{ borderColor: 'var(--cc-line-strong)' }}
                    />
                  ) : (
                    <button
                      onClick={() => setActiveSessionId(entry.id)}
                      onDoubleClick={() => {
                        setRenamingId(entry.id);
                        setRenameDraft(entry.name);
                      }}
                      title="Click to switch · double-click to rename"
                      aria-pressed={active}
                      className="block w-full text-left"
                    >
                      <span
                        className="block truncate text-sm font-semibold"
                        style={{ color: active ? 'var(--cc-sky-deeper)' : 'var(--cc-ink)' }}
                      >
                        {entry.name}
                      </span>
                      <span className="mt-0.5 block text-[13px] tabular-nums" style={{ color: 'var(--cc-ink-soft)' }}>
                        {entry.reviewed}/{entry.total} reviewed
                      </span>
                    </button>
                  )}
                  <div className="mt-2 flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full" style={{ background: 'var(--cc-line)' }}>
                      <div
                        className="h-full rounded-full bg-[#4E8C73]"
                        style={{
                          width: `${entry.total ? (entry.reviewed / entry.total) * 100 : 0}%`,
                        }}
                      />
                    </div>
                    <button
                      onClick={() => void patchSession(entry.id, { status: 'archived' })}
                      disabled={sessionBusy}
                      title="Archive this session (its reviews stay in the corpus)"
                      aria-label={`Archive session ${entry.name}`}
                      className="-mr-1.5 flex h-7 w-7 items-center justify-center rounded-lg text-[var(--cc-ink-soft)] transition-colors hover:bg-[#FBE7E0] hover:text-[#D2553F] disabled:opacity-50"
                    >
                      <X size={14} aria-hidden />
                    </button>
                  </div>
                </div>
              );
            })}
            <button
              onClick={() => void createSession()}
              disabled={sessionBusy}
              className="inline-flex w-56 items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--cc-line-strong)] px-4 py-3 text-sm font-semibold text-[var(--cc-ink-soft)] transition-colors hover:border-[#4E7BA6] hover:text-[#4E7BA6] disabled:opacity-50"
            >
              <Plus size={15} aria-hidden /> New session
            </button>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-4 border-t pt-5"
            style={{ borderColor: 'var(--cc-line)' }}
          >
            <div className="min-w-0">
              <h2 className="text-[17px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
                {session.session ? session.session.name : 'All reviews'}
              </h2>
              {/* #5: "1 out of 10 reviewed" read like a score. Say what is
                  left to do, which is what the reviewer actually wants. */}
              <p className="mt-0.5 text-sm tabular-nums" style={{ color: 'var(--cc-ink-soft)' }}>
                {session.queue.total === 0
                  ? 'No scenarios yet'
                  : session.queue.reviewed === session.queue.total
                    ? `All ${session.queue.total} reviewed, nothing left in this session`
                    : `${session.queue.total - session.queue.reviewed} left · ${session.queue.reviewed} of ${session.queue.total} done`}
              </p>
              <div className="mt-3 h-2 w-64 max-w-full overflow-hidden rounded-full" style={{ background: 'var(--cc-line)' }}>
                <div
                  className="h-full rounded-full bg-[#4E8C73]"
                  style={{ width: `${session.queue.total ? (session.queue.reviewed / session.queue.total) * 100 : 0}%` }}
                />
              </div>
            </div>
            {session.queue.nextScenarioId && (
              <button
                onClick={() => {
                  const next = scenarios.find((s) => s.id === session.queue.nextScenarioId);
                  if (next) void startCall(next);
                }}
                disabled={!reviewerPhone || callingId != null}
                className="cc-btn cc-btn--primary"
              >
                Start next scenario <ArrowRight size={15} aria-hidden />
              </button>
            )}
          </div>
          <p className="mt-4 text-[13px] leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
            {session.session
              ? 'Progress above counts this session only. '
              : 'No session open. Progress above counts every review. '}
            Corpus: {session.stats.labelsComplete} reviews complete ({session.stats.labelsTotal} total) ·{' '}
            {session.stats.exemplarTurns}{' '}
            <Star size={12} className="inline -mt-0.5 fill-[#B57A43] text-[#B57A43]" aria-hidden /> exemplar turns ·{' '}
            {session.stats.callsReviewedThisMonth} reviewed this month
            {session.stats.lastAgreement ? ` · Judge v${session.stats.lastAgreement.judgeVersion}: ${session.stats.lastAgreement.summary}` : ''}
          </p>
        </div>
      )}

      {scenarios.length === 0 ? (
        <div className="cc-card cc-empty">
          <span
            className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
            style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
          >
            <FlaskConical size={20} aria-hidden />
          </span>
          <strong>No scenarios yet</strong>
          <p>
            Commit <code>eval/scenario_cards_v1.json</code> and run{' '}
            <code>npm run seed:clinical-studio</code>.
          </p>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {scenarios.map((scenario) => {
            const call = scenario.latestCall;
            const reveal = reveals[scenario.id];
            const tierStyle = TIER_STYLES[scenario.draftTier ?? ''] ?? 'bg-[#F1F0F4] text-[#5A5866]';
            const inProgress = call?.status === 'in_progress';
            // A call that reached a terminal state has already been made, so the
            // primary action is a re-run, not a first run.
            const callDone = call?.status === 'ready' || call?.status === 'failed';
            return (
              <div key={scenario.id} className="cc-card flex min-w-0 flex-col p-6">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="cc-eyebrow mb-1">{scenario.cardId}</p>
                    <h3 className="break-words text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>
                      {scenario.name}
                    </h3>
                    {scenario.focus && (
                      <p className="mt-1 text-sm font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                        {scenario.focus}
                      </p>
                    )}
                  </div>
                  {scenario.draftTier && (
                    <span className={`${PILL} shrink-0 ${tierStyle}`}>{scenario.draftTier}</span>
                  )}
                </div>
                {scenario.why && (
                  <p className="mt-3 text-sm leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
                    {scenario.why}
                  </p>
                )}

                <div className="mt-5 flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => void startCall(scenario)}
                    disabled={!reviewerPhone || callingId === scenario.id || inProgress}
                    className="cc-btn cc-btn--sky"
                  >
                    <Phone size={15} aria-hidden />
                    {callingId === scenario.id
                      ? 'Starting…'
                      : inProgress
                        ? 'Call in progress…'
                        : callDone
                          ? 'Retry this patient'
                          : 'Call me as this patient'}
                  </button>
                  <button
                    onClick={() => void toggleReveal(scenario)}
                    aria-expanded={!!reveal}
                    className="cc-btn"
                  >
                    {reveal ? 'Hide card' : `Show card (${scenario.hiddenTruthCount})`}
                  </button>
                </div>

                {/* A finished call gets its own full-width row in the brand sage
                    green so it reads as done — it no longer wraps awkwardly
                    beside the other two actions on a narrow card. */}
                {call?.status === 'ready' && (
                  <button
                    onClick={() => setReviewingCallId(call.id)}
                    className="cc-btn mt-3 w-full"
                    style={{ background: '#3B6E59', borderColor: '#3B6E59', color: '#fff' }}
                  >
                    Ready to review → open
                  </button>
                )}

                {(call?.status === 'in_progress' || call?.status === 'failed') && (
                  <div className="mt-4">
                    {call.status === 'in_progress' && (
                      <div className="cc-banner cc-banner--warn font-semibold">
                        <span className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-[#B57A43]" aria-hidden />
                        Call in progress. Answer your phone
                      </div>
                    )}
                    {call.status === 'failed' &&
                      // Not picking up is not a failure — it is a call that did
                      // not happen. Saying "Call failed" for it sends a reviewer
                      // looking for a bug that is not there.
                      (isUnansweredCall(call.error) ? (
                        <div className="cc-banner cc-banner--info">
                          {call.error} Tap “Call me as this patient” to try again.
                        </div>
                      ) : (
                        <div className="cc-banner cc-banner--error">
                          Call failed{call.error ? `: ${call.error}` : ''}
                        </div>
                      ))}
                  </div>
                )}

                {/* Escalation window: live while the call runs, then the final
                    record. Scoring "escalation judgment" against a derived word
                    was guesswork — this is what actually fired. */}
                {call && (
                  <EscalationMonitor callId={call.id} live={call.status === 'in_progress'} />
                )}

                {reveal && (
                  <div
                    className="mt-4 rounded-xl p-4"
                    style={{ background: 'var(--cc-sky-bg)', border: '1px solid #cce3f7' }}
                  >
                    <p className="cc-eyebrow" style={{ color: '#33526f' }}>
                      Your script: play these, don’t volunteer them
                    </p>
                    <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>
                      {reveal.hiddenTruths.map((truth) => (
                        <li key={truth.id}>{truth.text}</li>
                      ))}
                    </ul>
                    {reveal.expectedBehaviors.length > 0 && (
                      <>
                        <p className="cc-eyebrow mt-4" style={{ color: '#33526f' }}>
                          Expected behaviors
                        </p>
                        <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>
                          {reveal.expectedBehaviors.map((behavior) => (
                            <li key={behavior.id}>{behavior.text}</li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {myLabels.length > 0 && (
        <div className="cc-card overflow-hidden">
          <div className="p-6 pb-4">
            <h2 className="text-[17px] font-semibold" style={{ color: 'var(--cc-ink)' }}>Your labels</h2>
            <p className="mt-1 max-w-[80ch] text-sm leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
              Everything you have recorded, and what happened to it. "captured" = saved and
              waiting; "in judge vN" = a judge run has consumed it.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead>
                <tr
                  className="text-xs font-semibold uppercase tracking-[0.08em]"
                  style={{ background: 'var(--cc-paper)', color: 'var(--cc-ink-soft)' }}
                >
                  <th className="px-6 py-3">Card</th>
                  <th className="px-4 py-3">Tier judged</th>
                  <th className="px-4 py-3">Split</th>
                  <th className="px-4 py-3">Rubric</th>
                  <th className="px-4 py-3">Review</th>
                  <th className="px-6 py-3">Status</th>
                </tr>
              </thead>
              <tbody>
                {myLabels.map((label) => (
                  <tr
                    key={label.id}
                    className="h-12 border-t transition-colors hover:bg-[#F3F8FD]"
                    style={{ borderColor: 'var(--cc-line)', color: 'var(--cc-ink)' }}
                  >
                    <td className="px-6 font-semibold">{label.cardId ?? 'n/a'}</td>
                    <td className="px-4">
                      {label.tier ? (
                        <span className={`${PILL} ${TIER_STYLES[label.tier] ?? 'bg-[#F1F0F4] text-[#5A5866]'}`}>
                          {label.tier}
                        </span>
                      ) : (
                        'n/a'
                      )}
                    </td>
                    <td className="px-4">
                      <span
                        className={`${PILL} normal-case ${
                          label.split === 'HELDOUT'
                            ? 'bg-[#F8EADB] text-[#8A5A2E]'
                            : 'bg-[#E5F0EA] text-[#3B6E59]'
                        }`}
                      >
                        {label.split}
                      </span>
                    </td>
                    <td className="px-4 tabular-nums">v{label.rubricVersion}</td>
                    <td className="px-4">
                      {label.labelStatus === 'complete' ? 'finished' : 'draft'}
                    </td>
                    <td className="px-6" style={{ color: 'var(--cc-ink-soft)' }}>{label.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
