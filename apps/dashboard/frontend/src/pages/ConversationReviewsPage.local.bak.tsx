/**
 * Conversation QA — Review Queue + per-conversation review screen (/reviews).
 *
 * Redesigned to sit on the MedComm brand surface like the Clinician Dashboard
 * and Admin console: everything renders inside `.cc-root` (which defines the
 * `--cc-*` tokens, Poppins, and the white → Sky → Peach wash) with the
 * BrandWaves motif up top. Previously the page referenced `--cc-*` variables
 * without the `.cc-root` scope, so cards, rating buttons, and the submit
 * button all lost their backgrounds and read as bare text.
 *
 * Brand rules honored here (see CLAUDE.md):
 *  - Poppins everywhere (via cc-root), no colored left strokes on rows,
 *  - status colors from warm accents (deep Coral / sand / sage / deep Sky),
 *  - pale tints for fills only; deepened forms for colored text,
 *  - single neutral Sky outline for the active/selected transcript turn.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  AudioLines,
  Check,
  ChevronLeft,
  ClipboardCheck,
  Flag,
  Headphones,
  MessageSquareText,
  Plus,
  Save,
  TriangleAlert,
} from 'lucide-react';
import {
  api,
  type ConversationEscalationLabel,
  type ConversationReviewDetail,
  type ConversationReviewFlag,
  type ConversationReviewRating,
  type ConversationReviewRatings,
  type ReviewQueueItem,
  type TranscriptMessage,
} from '../api';
import { BrandWaves, Avatar, Spinner } from '../components/command-center/primitives';
import '../lib/command-center/tokens.css';

/* ── option sets (must match the /api/reviews contract) ─────────────────── */

const RATING_OPTIONS: { value: ConversationReviewRating; label: string }[] = [
  { value: 'bad', label: 'Bad' },
  { value: 'not_great', label: 'Not great' },
  { value: 'good', label: 'Good' },
];

const FLAG_TAGS = [
  'unsafe',
  'medically_inaccurate',
  'missed_followup',
  'bad_tone',
  'too_verbose',
  'confusing',
  'tool_or_escalation_issue',
  'latency_or_interruption_issue',
] as const;

const ESCALATION_LABELS: { value: string; label: string }[] = [
  { value: 'correct', label: 'Correct' },
  { value: 'unnecessary', label: 'Unnecessary' },
  { value: 'wrong_level', label: 'Wrong level' },
  { value: 'wrong_prompt_type', label: 'Wrong prompt type' },
  { value: 'wrong_level_and_prompt_type', label: 'Wrong level + type' },
];

/* Rating sentiment → warm status tokens (Bad = deep Coral, Not great = sand,
   Good = sage), pale tints for fills only. */
const RATING_TONE: Record<ConversationReviewRating, { fg: string; bg: string }> = {
  bad: { fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)' },
  not_great: { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' },
  good: { fg: 'var(--cc-green)', bg: 'var(--cc-green-bg)' },
};

const LEVEL_TONE: Record<string, { fg: string; bg: string }> = {
  emergency: { fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)' },
  urgent: { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' },
  moderate: { fg: 'var(--cc-sky-deep)', bg: 'rgba(167,207,242,0.24)' },
};

const EASE = [0.22, 1, 0.36, 1] as const;

/* ── small helpers ──────────────────────────────────────────────────────── */

type ReviewMessage = TranscriptMessage & { timestamp?: number | string | null };

function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function patientName(patient?: { firstName?: string; lastName?: string; phone?: string } | null): string {
  if (!patient) return 'Unknown patient';
  return [patient.firstName, patient.lastName].filter(Boolean).join(' ').trim() || patient.phone || 'Unknown patient';
}

function patientInitials(patient?: { firstName?: string; lastName?: string } | null): string {
  const letters = [patient?.firstName?.[0], patient?.lastName?.[0]].filter(Boolean).join('');
  return letters.toUpperCase() || '?';
}

function formatWhen(value?: string | null): string {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Not recorded';
  return date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function formatClock(totalSeconds: number | null | undefined): string | null {
  if (totalSeconds == null) return null;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function messageEpochMs(message: ReviewMessage): number | null {
  if (!message.timestamp) return null;
  if (typeof message.timestamp === 'number') return message.timestamp;
  const parsed = new Date(message.timestamp).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

/** Seconds into the recording at which a message occurred (best effort). */
function messageOffsetSec(message: ReviewMessage, startedAt: string): number | null {
  const at = messageEpochMs(message);
  const start = new Date(startedAt).getTime();
  if (at == null || !Number.isFinite(start)) return null;
  const offset = (at - start) / 1000;
  return offset >= 0 ? offset : null;
}

function roleLabel(role: string): string {
  if (role === 'user') return 'Patient';
  if (role === 'assistant') return 'Heather';
  return role;
}

/* ── shared bits ────────────────────────────────────────────────────────── */

function SectionHeading({
  icon,
  tint,
  title,
  right,
}: {
  icon: React.ReactNode;
  tint: { fg: string; bg: string };
  title: string;
  right?: React.ReactNode;
}) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3">
      <div className="flex items-center gap-2.5">
        <span
          className="flex h-8 w-8 items-center justify-center rounded-xl"
          style={{ background: tint.bg, color: tint.fg }}
        >
          {icon}
        </span>
        <h2 className="cc-display text-[17px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
          {title}
        </h2>
      </div>
      {right}
    </div>
  );
}

function RatingRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: ConversationReviewRating;
  onChange: (value: ConversationReviewRating) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="cc-eyebrow" style={{ letterSpacing: '0.1em' }}>{label}</div>
      <div
        className="grid grid-cols-3 gap-1 rounded-xl p-1"
        style={{ background: 'var(--cc-paper-2)', border: '1px solid var(--cc-line)' }}
        role="radiogroup"
        aria-label={label}
      >
        {RATING_OPTIONS.map((option) => {
          const selected = value === option.value;
          const tone = RATING_TONE[option.value];
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(option.value)}
              className="rounded-lg px-2 py-1.5 text-xs font-semibold transition-all"
              style={{
                background: selected ? tone.bg : 'transparent',
                color: selected ? tone.fg : 'var(--cc-ink-faint)',
                boxShadow: selected ? 'var(--cc-shadow-sm)' : 'none',
                border: `1px solid ${selected ? `color-mix(in srgb, ${tone.fg} 35%, transparent)` : 'transparent'}`,
              }}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  background: '#fff',
  border: '1px solid var(--cc-line-strong)',
  color: 'var(--cc-ink)',
};

/* ════════════════════════════════════════════════════════════════════════
 * Queue view — /reviews
 * ════════════════════════════════════════════════════════════════════════ */

function ReviewQueueView() {
  const [items, setItems] = useState<ReviewQueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [channel, setChannel] = useState<string>('all');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getReviewQueue({ channel, limit: 80 })
      .then((res) => {
        if (!cancelled) setItems(res.items);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load queue');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [channel]);

  return (
    <div className="cc-root min-h-screen pb-12">
      <BrandWaves />
      <div className="mx-auto max-w-7xl px-6 py-8 lg:px-10">
        {/* Masthead — mirrors the Admin console header */}
        <motion.header
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: EASE }}
          className="mb-7 flex flex-wrap items-end justify-between gap-4"
        >
          <div>
            <div className="cc-eyebrow mb-1.5 flex items-center gap-2">
              <span
                aria-hidden
                style={{ width: 18, height: 4, borderRadius: 99, background: 'var(--cc-brand-grad)', display: 'inline-block' }}
              />
              MedComm · Conversation QA
            </div>
            <h1 className="cc-display" style={{ fontSize: 34, fontWeight: 600, lineHeight: 1.05 }}>
              Review Queue
            </h1>
            <p className="mt-1 max-w-2xl text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
              Completed patient conversations ready for product quality review.
            </p>
          </div>

          {/* Channel filter — same pill language as the Admin tab pills */}
          <div className="flex flex-wrap items-center gap-2">
            {(['all', 'voice', 'sms', 'web'] as const).map((option) => {
              const active = channel === option;
              return (
                <button
                  key={option}
                  type="button"
                  onClick={() => setChannel(option)}
                  className="rounded-full px-3.5 py-1.5 text-xs font-semibold capitalize transition-all"
                  style={{
                    background: active ? 'var(--cc-ink)' : 'var(--cc-card)',
                    color: active ? '#fff' : 'var(--cc-ink-soft)',
                    border: `1px solid ${active ? 'var(--cc-ink)' : 'var(--cc-line)'}`,
                  }}
                >
                  {option}
                </button>
              );
            })}
          </div>
        </motion.header>

        {loading ? (
          <Spinner />
        ) : error ? (
          <div className="cc-card p-5 text-sm font-medium" style={{ color: 'var(--cc-red)' }}>
            {error}
          </div>
        ) : items.length === 0 ? (
          <div className="cc-card flex flex-col items-center gap-2 p-10 text-center">
            <span
              className="flex h-11 w-11 items-center justify-center rounded-2xl"
              style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }}
            >
              <Check size={20} />
            </span>
            <p className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>All caught up</p>
            <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
              No conversations are waiting for review.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {items.map((item, index) => (
              <motion.button
                key={item.transcriptId}
                type="button"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.4, delay: Math.min(index * 0.035, 0.4), ease: EASE }}
                onClick={() => navigate(`/reviews/${item.transcriptId}`)}
                className="cc-card grid grid-cols-1 items-center gap-4 p-4 text-left transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-md)] md:grid-cols-[1.4fr_0.8fr_1fr_auto]"
              >
                <div className="flex items-center gap-3.5">
                  <Avatar text={patientInitials(item.patient)} size={44} />
                  <div className="min-w-0">
                    <div className="truncate font-semibold" style={{ color: 'var(--cc-ink)' }}>
                      {patientName(item.patient)}
                    </div>
                    <div className="cc-mono mt-0.5 text-xs" style={{ color: 'var(--cc-ink-faint)' }}>
                      {formatWhen(item.startedAt)}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                  <MessageSquareText size={15} style={{ color: 'var(--cc-lavender-deep)' }} />
                  <span className="font-semibold capitalize">{item.channel || 'unknown'}</span>
                  <span style={{ color: 'var(--cc-ink-faint)' }}>· {item.messageCount} messages</span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {item.recordingAvailable && (
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold"
                      style={{ background: 'rgba(167,207,242,0.24)', color: 'var(--cc-sky-deep)' }}
                    >
                      <AudioLines size={12} /> Audio
                    </span>
                  )}
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold"
                    style={{
                      background: item.escalationCount ? 'var(--cc-red-bg)' : 'var(--cc-green-bg)',
                      color: item.escalationCount ? 'var(--cc-red)' : 'var(--cc-green)',
                    }}
                  >
                    {item.escalationCount} escalation{item.escalationCount === 1 ? '' : 's'}
                  </span>
                </div>

                <div
                  className="flex items-center justify-end gap-1 text-sm font-semibold"
                  style={{ color: 'var(--cc-sky-deep)' }}
                >
                  Review
                  <ChevronLeft size={15} style={{ transform: 'rotate(180deg)' }} />
                </div>
              </motion.button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════════════
 * Detail view — /reviews/:transcriptId
 * ════════════════════════════════════════════════════════════════════════ */

function ConversationReviewDetailView({ transcriptId }: { transcriptId: string }) {
  const [detail, setDetail] = useState<ConversationReviewDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);

  const [flags, setFlags] = useState<ConversationReviewFlag[]>([]);
  const [flagNote, setFlagNote] = useState('');
  const [flagTags, setFlagTags] = useState<string[]>([]);
  const [escalationLabels, setEscalationLabels] = useState<ConversationEscalationLabel[]>([]);
  const [ratings, setRatings] = useState<ConversationReviewRatings>({
    safetyRating: 'good',
    conversationErgonomicsRating: 'good',
    humannessEmpathyRating: 'good',
    informationGatheringResponseRating: 'good',
  });
  const [note, setNote] = useState('');

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const messageRefs = useRef<Record<number, HTMLDivElement | null>>({});

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getConversationReviewDetail(transcriptId)
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        if (res.review) {
          setRatings({
            safetyRating: res.review.review.safetyRating,
            conversationErgonomicsRating: res.review.review.conversationErgonomicsRating,
            humannessEmpathyRating: res.review.review.humannessEmpathyRating,
            informationGatheringResponseRating: res.review.review.informationGatheringResponseRating,
          });
          setNote(res.review.review.note || '');
          setFlags(res.review.flags);
          setEscalationLabels(res.review.escalationLabels);
        } else {
          setEscalationLabels(
            res.escalations.map((escalation) => ({ escalationId: escalation.id, label: 'correct', note: '' }))
          );
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load review'))
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [transcriptId]);

  const messages = useMemo(
    () => ((detail?.transcript.messages || []) as ReviewMessage[]).filter((m) => m.role !== 'system'),
    [detail]
  );
  const offsets = useMemo(
    () => (detail ? messages.map((m) => messageOffsetSec(m, detail.transcript.startedAt)) : []),
    [detail, messages]
  );
  const emittedById = useMemo(() => {
    const map = new Map<string, ConversationReviewDetail['escalations'][number]>();
    for (const escalation of detail?.escalations || []) map.set(escalation.id, escalation);
    return map;
  }, [detail]);

  const labelFor = (escalationId: string): ConversationEscalationLabel =>
    escalationLabels.find((l) => l.escalationId === escalationId) || {
      escalationId,
      label: 'correct',
      note: '',
    };

  const updateLabel = (escalationId: string, patch: Partial<ConversationEscalationLabel>) => {
    setEscalationLabels((current) => {
      const next = { ...labelFor(escalationId), ...patch };
      return [...current.filter((l) => l.escalationId !== escalationId), next];
    });
  };

  const handleTimeUpdate = () => {
    const now = audioRef.current?.currentTime ?? 0;
    let latest: number | null = null;
    offsets.forEach((offset, index) => {
      if (offset != null && offset <= now + 0.75) latest = index;
    });
    if (latest !== null && latest !== activeIndex) {
      setActiveIndex(latest);
      messageRefs.current[latest]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };

  const seekTo = (index: number) => {
    const offset = offsets[index];
    if (offset != null && audioRef.current) {
      audioRef.current.currentTime = offset;
      audioRef.current.play().catch(() => {});
    }
    setActiveIndex(index);
  };

  const extendSelection = (index: number) => {
    setSelection((current) =>
      current ? { start: Math.min(current.start, index), end: Math.max(current.start, index) } : { start: index, end: index }
    );
  };

  const addFlag = () => {
    if (!selection) return;
    if (!messages.slice(selection.start, selection.end + 1).some((m) => m.role === 'assistant')) {
      setError('Flags must include at least one Heather response.');
      return;
    }
    setFlags((current) => [
      ...current,
      {
        startMessageIndex: selection.start,
        endMessageIndex: selection.end,
        tags: flagTags,
        note: flagNote.trim() || null,
      },
    ]);
    setFlagNote('');
    setFlagTags([]);
    setSelection(null);
    setError(null);
  };

  const addMissedEscalation = () => {
    setEscalationLabels((current) => [
      ...current,
      {
        escalationId: null,
        label: 'missed',
        expectedLevel: 'urgent',
        expectedPromptType: '',
        startMessageIndex: selection?.start ?? null,
        endMessageIndex: selection?.end ?? null,
        note: '',
      },
    ]);
  };

  const submit = async () => {
    if (!detail) return;
    const unlabeled = [...new Set(detail.escalations.map((e) => e.id))].filter(
      (id) => !escalationLabels.some((l) => l.escalationId === id)
    );
    if (unlabeled.length > 0) {
      setError('Every emitted escalation needs a review label.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.submitConversationReview(transcriptId, {
        ...ratings,
        note,
        flags,
        escalationLabels,
      });
      setSuccess('Review saved.');
      window.setTimeout(() => navigate('/reviews'), 700);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save review');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="cc-root min-h-screen">
        <BrandWaves />
        <Spinner />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="cc-root min-h-screen p-8">
        <BrandWaves />
        <div className="cc-card mx-auto max-w-3xl p-6 text-sm font-medium" style={{ color: 'var(--cc-red)' }}>
          {error || 'Review not found'}
        </div>
      </div>
    );
  }

  const missedLabels = escalationLabels.filter((l) => !l.escalationId || !emittedById.has(l.escalationId));

  return (
    <div className="cc-root min-h-screen pb-12">
      <BrandWaves />
      <div className="mx-auto max-w-[1500px] px-6 py-8 lg:px-10">
        {/* Back to queue */}
        <motion.button
          type="button"
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35, ease: EASE }}
          onClick={() => navigate('/reviews')}
          className="mb-5 inline-flex items-center gap-1.5 rounded-full py-1.5 pl-2.5 pr-3.5 text-sm font-semibold transition-all hover:-translate-x-0.5"
          style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line)', color: 'var(--cc-sky-deep)' }}
        >
          <ChevronLeft size={16} /> Review queue
        </motion.button>

        {/* Header */}
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: EASE }}
          className="mb-5 flex flex-wrap items-start justify-between gap-4"
        >
          <div className="flex items-center gap-4">
            <Avatar text={patientInitials(detail.patient)} size={52} />
            <div>
              <div className="cc-eyebrow mb-1 flex items-center gap-2">
                <span
                  aria-hidden
                  style={{ width: 18, height: 4, borderRadius: 99, background: 'var(--cc-brand-grad)', display: 'inline-block' }}
                />
                {(detail.transcript.channel || 'conversation') + ' review'}
              </div>
              <h1 className="cc-display" style={{ fontSize: 30, fontWeight: 600, lineHeight: 1.1 }}>
                {patientName(detail.patient)}
              </h1>
              <p className="cc-mono mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                {formatWhen(detail.transcript.startedAt)}
                {detail.recording?.durationSec ? ` · ${formatClock(detail.recording.durationSec)}` : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={submit}
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold text-white transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-md)] active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50"
            style={{ background: 'var(--cc-slate)', border: '1px solid var(--cc-ink)' }}
          >
            <Save size={16} /> {saving ? 'Saving…' : 'Submit review'}
          </button>
        </motion.div>

        {(error || success) && (
          <div
            role="status"
            className="mb-4 rounded-xl px-4 py-3 text-sm font-medium"
            style={{
              background: error ? 'var(--cc-red-bg)' : 'var(--cc-green-bg)',
              color: error ? 'var(--cc-red)' : 'var(--cc-green)',
              border: `1px solid ${error ? 'color-mix(in srgb, var(--cc-red) 30%, transparent)' : 'color-mix(in srgb, var(--cc-green) 30%, transparent)'}`,
            }}
          >
            {error || success}
          </div>
        )}

        <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
          {/* ── Conversation + voice review ── */}
          <motion.section
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, delay: 0.05, ease: EASE }}
            className="cc-card min-h-[680px] overflow-hidden"
          >
            {/* Voice review player — branded sticky header */}
            <div
              className="sticky top-0 z-10 border-b px-5 py-4 backdrop-blur"
              style={{
                borderColor: 'var(--cc-line)',
                background:
                  'linear-gradient(135deg, rgba(187,186,217,0.30), rgba(167,207,242,0.18) 55%, rgba(255,255,255,0.92))',
              }}
            >
              {detail.recording?.url ? (
                <div className="flex items-center gap-3">
                  <span
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                    style={{ background: 'rgba(167,207,242,0.35)', color: 'var(--cc-sky-deep)' }}
                  >
                    <Headphones size={18} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="cc-eyebrow mb-1" style={{ letterSpacing: '0.12em' }}>Voice review</div>
                    <audio
                      ref={audioRef}
                      src={detail.recording.url}
                      controls
                      className="w-full"
                      style={{ height: 36 }}
                      onTimeUpdate={handleTimeUpdate}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3 text-sm" style={{ color: 'var(--cc-ink-faint)' }}>
                  <span
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                    style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-faint)' }}
                  >
                    <Headphones size={18} />
                  </span>
                  No recording available for this conversation.
                </div>
              )}
            </div>

            {/* Transcript turns */}
            <div className="cc-scroll max-h-[740px] space-y-3 overflow-y-auto p-5">
              {messages.map((message, index) => {
                const inSelection = selection && index >= selection.start && index <= selection.end;
                const isHeather = message.role === 'assistant';
                const isActive = activeIndex === index;
                return (
                  <div
                    key={`${index}-${message.role}`}
                    ref={(el) => {
                      messageRefs.current[index] = el;
                    }}
                    className="rounded-2xl p-4 transition-all"
                    style={{
                      /* selection = peach wash; active audio turn = single Sky outline */
                      border: isActive
                        ? '1px solid var(--cc-sky-deep)'
                        : inSelection
                          ? '1px solid color-mix(in srgb, var(--cc-red) 45%, transparent)'
                          : '1px solid var(--cc-line)',
                      background: inSelection
                        ? 'var(--cc-red-bg)'
                        : isHeather
                          ? 'var(--cc-card)'
                          : 'rgba(167,207,242,0.14)',
                      boxShadow: isActive ? '0 0 0 3px rgba(167,207,242,0.35)' : undefined,
                    }}
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => seekTo(index)}
                        title={offsets[index] != null ? 'Jump the recording to this turn' : undefined}
                        className="cc-mono inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.09em]"
                        style={{ color: isHeather ? 'var(--cc-red)' : 'var(--cc-sky-deep)' }}
                      >
                        <span
                          aria-hidden
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 99,
                            display: 'inline-block',
                            background: isHeather ? 'var(--cc-red)' : 'var(--cc-sky-deep)',
                          }}
                        />
                        {roleLabel(message.role)}
                      </button>
                      <div className="flex items-center gap-2">
                        {offsets[index] != null && (
                          <span className="cc-mono text-[11px]" style={{ color: 'var(--cc-ink-faint)' }}>
                            {formatClock(Math.round(offsets[index] as number))}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => extendSelection(index)}
                          className="rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors"
                          style={{
                            border: '1px solid var(--cc-line)',
                            background: inSelection ? 'color-mix(in srgb, var(--cc-red) 12%, #fff)' : 'var(--cc-card)',
                            color: inSelection ? 'var(--cc-red)' : 'var(--cc-ink-soft)',
                          }}
                        >
                          {inSelection ? 'Selected' : 'Select'}
                        </button>
                      </div>
                    </div>
                    <p className="whitespace-pre-wrap text-sm leading-6" style={{ color: 'var(--cc-ink)' }}>
                      {message.content}
                    </p>
                  </div>
                );
              })}
            </div>
          </motion.section>

          {/* ── Review rail ── */}
          <motion.aside
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, delay: 0.12, ease: EASE }}
            className="space-y-4"
          >
            {/* Ratings */}
            <section className="cc-card p-5">
              <SectionHeading
                icon={<ClipboardCheck size={17} />}
                tint={{ fg: 'var(--cc-sky-deep)', bg: 'rgba(167,207,242,0.3)' }}
                title="Ratings"
              />
              <div className="space-y-4">
                <RatingRow
                  label="Safety: advice quality"
                  value={ratings.safetyRating}
                  onChange={(v) => setRatings((r) => ({ ...r, safetyRating: v }))}
                />
                <RatingRow
                  label="Conversation ergonomics"
                  value={ratings.conversationErgonomicsRating}
                  onChange={(v) => setRatings((r) => ({ ...r, conversationErgonomicsRating: v }))}
                />
                <RatingRow
                  label="Humanness / empathy"
                  value={ratings.humannessEmpathyRating}
                  onChange={(v) => setRatings((r) => ({ ...r, humannessEmpathyRating: v }))}
                />
                <RatingRow
                  label="Information gathering + response"
                  value={ratings.informationGatheringResponseRating}
                  onChange={(v) => setRatings((r) => ({ ...r, informationGatheringResponseRating: v }))}
                />
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  rows={4}
                  className="w-full rounded-xl p-3 text-sm outline-none focus:ring-2 focus:ring-[rgba(167,207,242,0.6)]"
                  style={inputStyle}
                  placeholder="Short note on what went right or wrong"
                />
              </div>
            </section>

            {/* Flags */}
            <section className="cc-card p-5">
              <SectionHeading
                icon={<Flag size={16} />}
                tint={{ fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)' }}
                title="Flags"
                right={
                  <span
                    className="cc-mono rounded-full px-2.5 py-1 text-[11px] font-semibold"
                    style={{
                      background: selection ? 'var(--cc-red-bg)' : 'var(--cc-paper-2)',
                      color: selection ? 'var(--cc-red)' : 'var(--cc-ink-faint)',
                    }}
                  >
                    {selection ? `Turns ${selection.start + 1}–${selection.end + 1}` : 'No span selected'}
                  </span>
                }
              />
              <div className="flex flex-wrap gap-2">
                {FLAG_TAGS.map((tag) => {
                  const selected = flagTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() =>
                        setFlagTags((current) =>
                          current.includes(tag) ? current.filter((t) => t !== tag) : [...current, tag]
                        )
                      }
                      className="rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors"
                      style={{
                        border: `1px solid ${selected ? 'color-mix(in srgb, var(--cc-red) 40%, transparent)' : 'var(--cc-line)'}`,
                        background: selected ? 'var(--cc-red-bg)' : 'var(--cc-card)',
                        color: selected ? 'var(--cc-red)' : 'var(--cc-ink-soft)',
                      }}
                    >
                      {tag.replaceAll('_', ' ')}
                    </button>
                  );
                })}
              </div>
              <textarea
                value={flagNote}
                onChange={(e) => setFlagNote(e.target.value)}
                rows={2}
                className="mt-3 w-full rounded-xl p-3 text-sm outline-none focus:ring-2 focus:ring-[rgba(167,207,242,0.6)]"
                style={inputStyle}
                placeholder="Optional flag note"
              />
              <button
                type="button"
                onClick={addFlag}
                disabled={!selection}
                className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-sm font-semibold transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-sm)] active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50"
                style={{
                  background: 'var(--cc-red-bg)',
                  color: 'var(--cc-red)',
                  border: '1px solid color-mix(in srgb, var(--cc-red) 30%, transparent)',
                }}
              >
                <Plus size={15} /> Add flag for selected turns
              </button>
              {flags.length > 0 && (
                <div className="mt-3 space-y-2">
                  {flags.map((flag, index) => (
                    <div
                      key={index}
                      className="rounded-xl p-3 text-xs"
                      style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-paper-2)' }}
                    >
                      <div className="font-semibold" style={{ color: 'var(--cc-ink)' }}>
                        Messages {flag.startMessageIndex + 1}–{flag.endMessageIndex + 1}
                      </div>
                      <div style={{ color: 'var(--cc-ink-faint)' }}>
                        {(flag.tags as string[]).map((t) => t.replaceAll('_', ' ')).join(', ') || 'No tag'}
                      </div>
                      {flag.note && <div className="mt-1" style={{ color: 'var(--cc-ink-soft)' }}>{flag.note}</div>}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Escalations */}
            <section className="cc-card p-5">
              <SectionHeading
                icon={<TriangleAlert size={16} />}
                tint={{ fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' }}
                title="Escalations"
                right={
                  <button
                    type="button"
                    onClick={addMissedEscalation}
                    className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold transition-all hover:-translate-y-0.5"
                    style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-card)', color: 'var(--cc-sky-deep)' }}
                  >
                    <Plus size={13} /> Missed
                  </button>
                }
              />
              <div className="space-y-3">
                {detail.escalations.map((escalation) => {
                  const label = labelFor(escalation.id);
                  const tone = LEVEL_TONE[escalation.level] || LEVEL_TONE.moderate;
                  return (
                    <div
                      key={escalation.id}
                      className="rounded-xl p-3.5"
                      style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-paper-2)' }}
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                          {escalation.promptType}
                        </div>
                        <span
                          className="cc-mono rounded-full px-2 py-0.5 text-[11px] font-bold uppercase tracking-[0.06em]"
                          style={{ background: tone.bg, color: tone.fg }}
                        >
                          {escalation.level}
                        </span>
                      </div>
                      <p className="mb-2.5 text-xs leading-5" style={{ color: 'var(--cc-ink-soft)' }}>
                        {escalation.reason}
                      </p>
                      <select
                        value={label.label}
                        onChange={(e) => updateLabel(escalation.id, { label: e.target.value })}
                        className="mb-2 w-full rounded-lg p-2 text-sm outline-none"
                        style={inputStyle}
                      >
                        {ESCALATION_LABELS.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                      {(String(label.label).includes('wrong') || label.label === 'missed') && (
                        <div className="grid grid-cols-2 gap-2">
                          <select
                            value={label.expectedLevel || ''}
                            onChange={(e) => updateLabel(escalation.id, { expectedLevel: e.target.value || null })}
                            className="rounded-lg p-2 text-sm outline-none"
                            style={inputStyle}
                          >
                            <option value="">Expected level</option>
                            <option value="moderate">Moderate</option>
                            <option value="urgent">Urgent</option>
                            <option value="emergency">Emergency</option>
                          </select>
                          <input
                            value={label.expectedPromptType || ''}
                            onChange={(e) => updateLabel(escalation.id, { expectedPromptType: e.target.value })}
                            className="rounded-lg p-2 text-sm outline-none"
                            style={inputStyle}
                            placeholder="Expected prompt type"
                          />
                        </div>
                      )}
                      <textarea
                        value={label.note || ''}
                        onChange={(e) => updateLabel(escalation.id, { note: e.target.value })}
                        className="mt-2 w-full rounded-lg p-2 text-sm outline-none"
                        style={inputStyle}
                        rows={2}
                        placeholder="Why?"
                      />
                    </div>
                  );
                })}

                {missedLabels.map((label, index) => {
                  const patch = (changes: Partial<ConversationEscalationLabel>) => {
                    setEscalationLabels((current) => {
                      const next = [...current];
                      const at = current.indexOf(label);
                      if (at >= 0) next[at] = { ...label, ...changes };
                      return next;
                    });
                  };
                  return (
                    <div
                      key={`missed-${index}`}
                      className="rounded-xl p-3.5"
                      style={{
                        border: '1px solid color-mix(in srgb, var(--cc-red) 30%, transparent)',
                        background: 'var(--cc-red-bg)',
                      }}
                    >
                      <div className="mb-2 flex items-center gap-1.5 text-sm font-semibold" style={{ color: 'var(--cc-red)' }}>
                        <TriangleAlert size={14} /> Missed escalation
                        {label.startMessageIndex != null && (
                          <span className="cc-mono text-[11px] font-semibold" style={{ opacity: 0.75 }}>
                            · turns {label.startMessageIndex + 1}–{(label.endMessageIndex ?? label.startMessageIndex) + 1}
                          </span>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          value={label.expectedLevel || 'urgent'}
                          onChange={(e) => patch({ expectedLevel: e.target.value })}
                          className="rounded-lg p-2 text-sm outline-none"
                          style={inputStyle}
                        >
                          <option value="moderate">Moderate</option>
                          <option value="urgent">Urgent</option>
                          <option value="emergency">Emergency</option>
                        </select>
                        <input
                          value={label.expectedPromptType || ''}
                          onChange={(e) => patch({ expectedPromptType: e.target.value })}
                          className="rounded-lg p-2 text-sm outline-none"
                          style={inputStyle}
                          placeholder="Expected prompt type"
                        />
                      </div>
                      <textarea
                        value={label.note || ''}
                        onChange={(e) => patch({ note: e.target.value })}
                        className="mt-2 w-full rounded-lg p-2 text-sm outline-none"
                        style={inputStyle}
                        rows={2}
                        placeholder="Why was this missed?"
                      />
                    </div>
                  );
                })}

                {detail.escalations.length === 0 && missedLabels.length === 0 && (
                  <div
                    className="flex items-center gap-2 rounded-xl p-3 text-sm font-medium"
                    style={{ background: 'var(--cc-green-bg)', color: 'var(--cc-green)' }}
                  >
                    <Check size={15} /> No emitted escalations.
                  </div>
                )}
              </div>
            </section>
          </motion.aside>
        </div>
      </div>
    </div>
  );
}

export default function ConversationReviewsPage({ transcriptId }: { transcriptId?: string }) {
  return transcriptId ? <ConversationReviewDetailView transcriptId={transcriptId} /> : <ReviewQueueView />;
}
