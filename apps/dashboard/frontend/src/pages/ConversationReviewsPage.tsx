/**
 * Conversation Feedback — Review Queue + per-conversation review screen (/reviews).
 *
 * Renders on the MedComm brand surface (`.cc-root`: Poppins, the white → Sky →
 * Peach wash, BrandWaves motif up top) matching the Clinician Dashboard and
 * Admin console. The queue is a filterable/sortable feedback dashboard over
 * reviewed conversations (rating, date, channel); the detail screen is where a
 * reviewer actually rates a conversation, flags spans, and labels escalations.
 *
 * Brand rules honored here (see CLAUDE.md):
 *  - Poppins everywhere (via cc-root), no colored left strokes on rows,
 *  - status colors from warm accents (deep Coral / sand / sage / deep Sky),
 *  - pale tints for fills only; deepened forms for colored text,
 *  - single neutral Sky outline for the active/selected transcript turn.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Flag,
  Headphones,
  Play,
  SearchX,
  MessageSquareText,
  Plus,
  Save,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
} from 'lucide-react';
import {
  api,
  fetchRecordingPlayback,
  type ConversationEscalationLabel,
  type ConversationReviewEscalationLabel,
  type ConversationReviewExpectedLevel,
  type ConversationReviewDetail,
  type ConversationReviewFlag,
  type ConversationReviewQueueItem,
  type ConversationReviewRating,
  type ConversationReviewRatings,
  type TranscriptMessage,
} from '../api';
import { Avatar, KpiCard, KpiSkeleton, PageHeader, PageShell, Spinner } from '../components/command-center/primitives';
import { RecordingDownloadButton } from '../components/SecureRecordingAudio';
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
  bad: { fg: '#B04431', bg: 'var(--cc-red-bg)' },
  not_great: { fg: '#8A5A2E', bg: 'var(--cc-amber-bg)' },
  good: { fg: '#3B6E59', bg: 'var(--cc-green-bg)' },
};
const RATING_LABEL: Record<ConversationReviewRating, string> = {
  bad: 'Bad',
  not_great: 'Not great',
  good: 'Good',
};

const LEVEL_TONE: Record<string, { fg: string; bg: string }> = {
  emergency: { fg: '#B04431', bg: 'var(--cc-red-bg)' },
  urgent: { fg: '#8A5A2E', bg: 'var(--cc-amber-bg)' },
  moderate: { fg: 'var(--cc-sky-deeper)', bg: 'var(--cc-sky-bg)' },
};

/* Display casing for the stored channel key ("sms" must not render as "Sms"). */
const CHANNEL_LABEL: Record<string, string> = { voice: 'Voice', sms: 'SMS', web: 'Web' };

const EASE = [0.22, 1, 0.36, 1] as const;

type RatingFilter = 'all' | ConversationReviewRating | 'unreviewed';
type DateFilter = 'all' | '24h' | '7d' | '30d';
type SortOrder = 'newest' | 'oldest' | 'lowest_rated';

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

const DATE_FILTER_MS: Record<Exclude<DateFilter, 'all'>, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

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

/* Same segmented control as the Clinical Studio scorecard: the selected
   segment is a solid slate fill (unmistakable at the shell's 0.8 zoom) and the
   sentiment rides on a small tone dot rather than a pale tinted fill. */
const RATING_DOT: Record<ConversationReviewRating, [string, string]> = {
  bad: ['#D2553F', '#F59A86'],
  not_great: ['#B57A43', '#EBC79B'],
  good: ['#4E8C73', '#9AD0B7'],
};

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
      <div className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>{label}</div>
      <div
        className="grid grid-cols-3 gap-1 rounded-xl p-1"
        style={{ background: 'var(--cc-paper)', border: '1px solid var(--cc-line)' }}
        role="radiogroup"
        aria-label={label}
      >
        {RATING_OPTIONS.map((option) => {
          const selected = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(option.value)}
              className={`inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg px-2 text-[13px] font-semibold transition-colors ${
                selected
                  ? 'bg-[var(--cc-slate)] text-white shadow-[var(--cc-shadow-sm)]'
                  : 'text-[var(--cc-ink-soft)] hover:bg-white hover:text-[var(--cc-ink)]'
              }`}
            >
              <span
                aria-hidden
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: RATING_DOT[option.value][selected ? 1 : 0] }}
              />
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Compact pill for a summary rating, used on queue cards. */
function RatingPill({ rating }: { rating: ConversationReviewRating | null | undefined }) {
  if (!rating) {
    return (
      <span
        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold"
        style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}
      >
        Not yet reviewed
      </span>
    );
  }
  const tone = RATING_TONE[rating];
  const Icon = rating === 'good' ? ThumbsUp : rating === 'bad' ? ThumbsDown : Sparkles;
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold"
      style={{ background: tone.bg, color: tone.fg }}
    >
      <Icon size={12} aria-hidden /> {RATING_LABEL[rating]}
    </span>
  );
}

const inputStyle: React.CSSProperties = {
  background: '#fff',
  border: '1px solid var(--cc-line-strong)',
  color: 'var(--cc-ink)',
};

/* ════════════════════════════════════════════════════════════════════════
 * Queue view — /reviews  (feedback dashboard: filter + sort + browse)
 * ════════════════════════════════════════════════════════════════════════ */

function FilterPillGroup<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className="cc-chip"
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function ReviewQueueView() {
  const [items, setItems] = useState<ConversationReviewQueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [channel, setChannel] = useState<string>('all');
  const [rating, setRating] = useState<RatingFilter>('all');
  const [dateFilter, setDateFilter] = useState<DateFilter>('all');
  const [sort, setSort] = useState<SortOrder>('newest');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getReviewQueue({ channel, limit: 100, includeReviewed: true })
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

  const kpis = useMemo(() => {
    const reviewed = items.filter((item) => item.reviewedAt);
    const good = reviewed.filter((item) => item.overallRating === 'good').length;
    const flagged = reviewed.filter((item) => item.overallRating && item.overallRating !== 'good').length;
    const pending = items.length - reviewed.length;
    return {
      total: items.length,
      goodPct: reviewed.length ? Math.round((good / reviewed.length) * 100) : null,
      flagged,
      pending,
    };
  }, [items]);

  const visibleItems = useMemo(() => {
    const now = Date.now();
    let rows = items.filter((item) => {
      if (rating === 'unreviewed' && item.reviewedAt) return false;
      if (rating !== 'all' && rating !== 'unreviewed' && item.overallRating !== rating) return false;
      if (dateFilter !== 'all') {
        const started = new Date(item.startedAt).getTime();
        if (!Number.isFinite(started) || now - started > DATE_FILTER_MS[dateFilter]) return false;
      }
      return true;
    });

    rows = [...rows].sort((a, b) => {
      if (sort === 'lowest_rated') {
        const severity: Record<string, number> = { bad: 0, not_great: 1, good: 2 };
        const av = a.overallRating ? severity[a.overallRating] : 3;
        const bv = b.overallRating ? severity[b.overallRating] : 3;
        if (av !== bv) return av - bv;
      }
      const at = new Date(a.startedAt).getTime();
      const bt = new Date(b.startedAt).getTime();
      return sort === 'oldest' ? at - bt : bt - at;
    });

    return rows;
  }, [items, rating, dateFilter, sort]);

  return (
    <div className="cc-root">
      <PageShell>
        <PageHeader
          eyebrow="MedComm · Conversation Feedback"
          title="Reviews"
          sub="How Heather's conversations are landing: reviewer ratings, notes, and escalation calls, all in one place."
        />

        {/* KPI strip */}
        <div className="mb-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
          {loading ? (
            <>
              <KpiSkeleton /> <KpiSkeleton /> <KpiSkeleton /> <KpiSkeleton />
            </>
          ) : (
            <>
              <KpiCard
                eyebrow="Conversations"
                value={kpis.total}
                label="in the feedback list"
                accent="var(--cc-sky-deep)"
                icon={<MessageSquareText size={17} />}
                delay={0}
              />
              <KpiCard
                eyebrow="Rated good"
                value={kpis.goodPct != null ? `${kpis.goodPct}%` : 'n/a'}
                label="of reviewed calls"
                accent="var(--cc-green)"
                icon={<ThumbsUp size={17} />}
                delay={0.04}
              />
              <KpiCard
                eyebrow="Flagged"
                value={kpis.flagged}
                label="not great or bad"
                accent="var(--cc-red)"
                icon={<Flag size={17} />}
                delay={0.08}
              />
              <KpiCard
                eyebrow="Awaiting review"
                value={kpis.pending}
                label="not yet rated"
                accent="var(--cc-amber)"
                icon={<ClipboardCheck size={17} />}
                delay={0.12}
              />
            </>
          )}
        </div>

        {/* Filter bar */}
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.1, ease: EASE }}
          className="cc-card mb-6 flex flex-col gap-4 p-5"
        >
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <span className="cc-eyebrow">Rating</span>
              <FilterPillGroup
                value={rating}
                onChange={setRating}
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'good', label: 'Good' },
                  { value: 'not_great', label: 'Not great' },
                  { value: 'bad', label: 'Bad' },
                  { value: 'unreviewed', label: 'Unreviewed' },
                ]}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="cc-eyebrow">Channel</span>
              <FilterPillGroup
                value={channel}
                onChange={setChannel}
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'voice', label: 'Voice' },
                  { value: 'sms', label: 'SMS' },
                  { value: 'web', label: 'Web' },
                ]}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
            <div className="flex flex-wrap items-center gap-3">
              <span className="cc-eyebrow">Date</span>
              <FilterPillGroup
                value={dateFilter}
                onChange={setDateFilter}
                options={[
                  { value: 'all', label: 'All time' },
                  { value: '24h', label: 'Last 24h' },
                  { value: '7d', label: 'Last 7 days' },
                  { value: '30d', label: 'Last 30 days' },
                ]}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="cc-eyebrow">Sort</span>
              <select
                value={sort}
                onChange={(event) => setSort(event.target.value as SortOrder)}
                aria-label="Sort conversations"
                className="h-9 rounded-xl px-3 text-[13px] font-semibold"
                style={inputStyle}
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="lowest_rated">Lowest rated first</option>
              </select>
            </div>
            <span className="ml-auto text-[13px] font-semibold tabular-nums" style={{ color: 'var(--cc-ink-soft)' }}>
              {visibleItems.length} of {items.length}
            </span>
          </div>
        </motion.div>

        {loading ? (
          <Spinner />
        ) : error ? (
          <div className="cc-banner cc-banner--error" role="alert">
            {error}
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="cc-card cc-empty">
            <span
              className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
              style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
            >
              <SearchX size={20} aria-hidden />
            </span>
            <strong>Nothing matches these filters</strong>
            <p>Try widening the date range or clearing a filter.</p>
          </div>
        ) : (
          <div className="cc-card overflow-hidden">
            {/* Column header — same table treatment as the rest of the app. */}
            <div
              className="hidden items-center gap-4 px-5 py-3 text-xs font-semibold uppercase tracking-[0.08em] md:grid md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1.4fr)_96px]"
              style={{ background: 'var(--cc-paper)', color: 'var(--cc-ink-soft)', borderBottom: '1px solid var(--cc-line)' }}
            >
              <span>Patient</span>
              <span>Channel</span>
              <span>Rating</span>
              <span>Reviewer note</span>
              <span className="text-right">Action</span>
            </div>
            <AnimatePresence initial={false}>
              {visibleItems.map((item, index) => (
                <motion.button
                  key={item.transcriptId}
                  type="button"
                  layout
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.3, delay: Math.min(index * 0.025, 0.3), ease: EASE }}
                  onClick={() => navigate(`/reviews/${item.transcriptId}`)}
                  className="grid w-full grid-cols-1 items-center gap-x-4 gap-y-2 border-b px-5 py-4 text-left transition-colors last:border-b-0 hover:bg-[#F3F8FD] md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1.4fr)_96px]"
                  style={{ borderColor: 'var(--cc-line)' }}
                >
                  <div className="flex min-w-0 items-center gap-3.5">
                    <Avatar text={patientInitials(item.patient)} size={44} />
                    <div className="min-w-0">
                      <div className="truncate text-[15px] font-semibold" style={{ color: 'var(--cc-ink)' }}>
                        {patientName(item.patient)}
                      </div>
                      <div className="cc-mono mt-0.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                        {formatWhen(item.startedAt)}
                      </div>
                    </div>
                  </div>

                  <div className="flex min-w-0 items-center gap-2 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                    <MessageSquareText size={15} className="shrink-0" style={{ color: 'var(--cc-lavender-deep)' }} aria-hidden />
                    <span className="font-semibold" style={{ color: 'var(--cc-ink)' }}>
                      {CHANNEL_LABEL[item.channel] || item.channel || 'Unknown'}
                    </span>
                    <span className="truncate tabular-nums">· {item.messageCount} messages</span>
                  </div>

                  <div>
                    <RatingPill rating={item.overallRating} />
                  </div>

                  <div className="min-w-0 truncate text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                    {item.reviewNote ? <span className="italic">“{item.reviewNote}”</span> : item.escalationCount ? (
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold"
                        style={{ background: 'var(--cc-red-bg)', color: '#B04431' }}
                      >
                        <TriangleAlert size={12} aria-hidden />
                        {item.escalationCount} escalation{item.escalationCount === 1 ? '' : 's'}
                      </span>
                    ) : (
                      'No reviewer note yet'
                    )}
                  </div>

                  <div
                    className="flex items-center gap-1 text-sm font-semibold md:justify-end"
                    style={{ color: 'var(--cc-sky-deep)' }}
                  >
                    {item.reviewedAt ? 'View' : 'Review'}
                    <ChevronRight size={15} aria-hidden />
                  </div>
                </motion.button>
              ))}
            </AnimatePresence>
          </div>
        )}
      </PageShell>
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

  // Recording audio is fetched through the authenticated proxy on demand (not
  // on open) so merely viewing a review never writes a playback-audit row.
  const [audioSrc, setAudioSrc] = useState<string | null>(null);
  const [audioLoading, setAudioLoading] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  useEffect(() => {
    setAudioSrc(null);
    setAudioError(null);
  }, [transcriptId]);
  useEffect(() => () => {
    if (audioSrc) URL.revokeObjectURL(audioSrc);
  }, [audioSrc]);
  const loadRecordingAudio = async (recordingId: string) => {
    try {
      setAudioLoading(true);
      setAudioError(null);
      const blob = await fetchRecordingPlayback(recordingId);
      setAudioSrc(URL.createObjectURL(blob));
      window.setTimeout(() => void audioRef.current?.play().catch(() => {}), 0);
    } catch (err) {
      setAudioError(err instanceof Error ? err.message : 'Could not load recording');
    } finally {
      setAudioLoading(false);
    }
  };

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
          // A saved row omits escalationId when the reviewer added it as a
          // "missed escalation"; the component's own checks treat that as null,
          // so normalize on the way in rather than carrying undefined through.
          setEscalationLabels(
            res.review.escalationLabels.map((label) => ({
              ...label,
              escalationId: label.escalationId ?? null,
            }))
          );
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
      <div className="cc-root">
        <PageShell>
          <Spinner />
        </PageShell>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="cc-root">
        <PageShell>
          <button type="button" onClick={() => navigate('/reviews')} className="cc-btn cc-btn--sm mb-5">
            <ChevronLeft size={15} aria-hidden /> Reviews
          </button>
          <PageHeader eyebrow="Conversation review" title="Review" />
          <div className="cc-banner cc-banner--error" role="alert">
            {error || 'Review not found'}
          </div>
        </PageShell>
      </div>
    );
  }

  const missedLabels = escalationLabels.filter((l) => !l.escalationId || !emittedById.has(l.escalationId));

  return (
    <div className="cc-root">
      <PageShell>
        {/* Back to queue */}
        <button type="button" onClick={() => navigate('/reviews')} className="cc-btn cc-btn--sm mb-5">
          <ChevronLeft size={15} aria-hidden /> Reviews
        </button>

        <PageHeader
          eyebrow={(CHANNEL_LABEL[detail.transcript.channel || ''] || detail.transcript.channel || 'conversation') + ' review'}
          title={
            <span className="flex min-w-0 items-center gap-4">
              <Avatar text={patientInitials(detail.patient)} size={48} />
              <span className="min-w-0 break-words">{patientName(detail.patient)}</span>
            </span>
          }
          sub={
            <span className="cc-mono">
              {formatWhen(detail.transcript.startedAt)}
              {detail.recording?.durationSec ? ` · ${formatClock(detail.recording.durationSec)}` : ''}
            </span>
          }
          actions={
            <button type="button" onClick={submit} disabled={saving} className="cc-btn cc-btn--primary">
              <Save size={16} aria-hidden /> {saving ? 'Saving…' : 'Submit review'}
            </button>
          }
        />

        {(error || success) && (
          <div role="status" className={`cc-banner mb-4 ${error ? 'cc-banner--error' : 'cc-banner--ok'}`}>
            {error || success}
          </div>
        )}

        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_440px]">
          {/* ── Conversation + voice review ── */}
          <motion.section
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, delay: 0.05, ease: EASE }}
            className="cc-card min-w-0 overflow-hidden"
          >
            {/* Recording block — same layout as the Clinical Studio review. */}
            <div className="flex items-center gap-3 border-b px-5 py-4" style={{ borderColor: 'var(--cc-line)' }}>
              {detail.recording && detail.recording.status === 'stored' && (detail.recording.playbackPath || detail.recording.url) ? (
                <>
                  <span
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                    style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
                  >
                    <Headphones size={18} aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="cc-eyebrow mb-1">Recording</div>
                    {audioSrc ? (
                      <audio
                        ref={audioRef}
                        src={audioSrc}
                        controls
                        className="block h-10 w-full"
                        onTimeUpdate={handleTimeUpdate}
                      />
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void loadRecordingAudio(detail.recording!.id)}
                          disabled={audioLoading}
                          className="cc-btn cc-btn--sm"
                        >
                          <Play size={13} aria-hidden />
                          {audioLoading ? 'Loading secure audio…' : 'Play recording'}
                        </button>
                        {audioError ? (
                          <span className="text-[13px] font-medium" style={{ color: 'var(--cc-red)' }}>{audioError}</span>
                        ) : null}
                      </div>
                    )}
                  </div>
                  <RecordingDownloadButton recording={detail.recording} className="shrink-0" />
                </>
              ) : (
                <>
                  <span
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                    style={{ background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' }}
                  >
                    <Headphones size={18} aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <div className="cc-eyebrow mb-1">Recording</div>
                    <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                      No recording available for this conversation.
                    </p>
                  </div>
                </>
              )}
            </div>

            {/* Transcript turns — patient = pale Sky, right; Heather = white
                card, left (same bubbles as the Clinical Studio review). */}
            <div className="cc-scroll max-h-[900px] space-y-3 overflow-y-auto p-5">
              {messages.map((message, index) => {
                const inSelection = selection && index >= selection.start && index <= selection.end;
                const isHeather = message.role === 'assistant';
                const isActive = activeIndex === index;
                return (
                  <div key={`${index}-${message.role}`} className={`flex ${isHeather ? 'justify-start' : 'justify-end'}`}>
                    <div
                      ref={(el) => {
                        messageRefs.current[index] = el;
                      }}
                      className="w-fit min-w-[min(100%,20rem)] max-w-[88%] rounded-2xl px-4 py-3 transition-shadow"
                      style={{
                        /* selection = peach wash; active audio turn = single Sky outline */
                        border: isActive
                          ? '1px solid var(--cc-sky-deep)'
                          : inSelection
                            ? '1px solid color-mix(in srgb, var(--cc-red) 45%, transparent)'
                            : `1px solid ${isHeather ? 'var(--cc-line)' : '#cce3f7'}`,
                        background: inSelection
                          ? 'var(--cc-red-bg)'
                          : isHeather
                            ? 'var(--cc-card)'
                            : 'var(--cc-sky-bg)',
                        boxShadow: isActive ? '0 0 0 3px rgba(167,207,242,0.45)' : undefined,
                      }}
                    >
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                        <button
                          type="button"
                          onClick={() => seekTo(index)}
                          title={offsets[index] != null ? 'Jump the recording to this turn' : undefined}
                          className="cc-eyebrow inline-flex items-center gap-2"
                        >
                          {roleLabel(message.role)}
                          {offsets[index] != null && (
                            <span className="cc-mono text-xs font-medium normal-case tracking-normal" style={{ color: 'var(--cc-ink-soft)' }}>
                              {formatClock(Math.round(offsets[index] as number))}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          aria-pressed={!!inSelection}
                          onClick={() => extendSelection(index)}
                          className="rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors"
                          style={{
                            border: `1px solid ${inSelection ? 'color-mix(in srgb, var(--cc-red) 40%, transparent)' : 'var(--cc-line-strong)'}`,
                            background: '#fff',
                            color: inSelection ? '#B04431' : 'var(--cc-ink-soft)',
                          }}
                        >
                          {inSelection ? 'Selected' : 'Select'}
                        </button>
                      </div>
                      <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>
                        {message.content}
                      </p>
                    </div>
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
            <section className="cc-card p-6">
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
                  aria-label="Review note"
                  className="w-full rounded-xl px-3.5 py-2.5 text-[15px] leading-relaxed"
                  style={inputStyle}
                  placeholder="Short note on what went right or wrong"
                />
              </div>
            </section>

            {/* Flags */}
            <section className="cc-card p-6">
              <SectionHeading
                icon={<Flag size={16} />}
                tint={{ fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)' }}
                title="Flags"
                right={
                  <span
                    className="cc-mono rounded-full px-2.5 py-1 text-xs font-semibold"
                    style={{
                      background: selection ? 'var(--cc-red-bg)' : 'var(--cc-paper-2)',
                      color: selection ? '#B04431' : 'var(--cc-ink-soft)',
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
                      aria-pressed={selected}
                      className="cc-chip"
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
                aria-label="Flag note"
                className="mt-3 w-full rounded-xl px-3.5 py-2.5 text-sm"
                style={inputStyle}
                placeholder="Optional flag note"
              />
              <button
                type="button"
                onClick={addFlag}
                disabled={!selection}
                className="cc-btn mt-3 w-full"
                style={{ color: '#B04431', borderColor: 'color-mix(in srgb, var(--cc-red) 35%, transparent)', background: 'var(--cc-red-bg)' }}
              >
                <Plus size={15} /> Add flag for selected turns
              </button>
              {flags.length > 0 && (
                <div className="mt-3 space-y-2">
                  {flags.map((flag, index) => (
                    <div
                      key={index}
                      className="rounded-xl p-3 text-[13px] leading-relaxed"
                      style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-paper)' }}
                    >
                      <div className="font-semibold" style={{ color: 'var(--cc-ink)' }}>
                        Messages {flag.startMessageIndex + 1}–{flag.endMessageIndex + 1}
                      </div>
                      <div style={{ color: 'var(--cc-ink-soft)' }}>
                        {(flag.tags as string[]).map((t) => t.replaceAll('_', ' ')).join(', ') || 'No tag'}
                      </div>
                      {flag.note && <div className="mt-1" style={{ color: 'var(--cc-ink-soft)' }}>{flag.note}</div>}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Escalations */}
            <section className="cc-card p-6">
              <SectionHeading
                icon={<TriangleAlert size={16} />}
                tint={{ fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' }}
                title="Escalations"
                right={
                  <button
                    type="button"
                    onClick={addMissedEscalation}
                    className="cc-btn cc-btn--sm"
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
                      className="rounded-xl p-4"
                      style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-paper)' }}
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="min-w-0 break-all text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                          {escalation.promptType}
                        </div>
                        <span
                          className="shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold capitalize"
                          style={{ background: tone.bg, color: tone.fg }}
                        >
                          {escalation.level}
                        </span>
                      </div>
                      <p className="mb-3 text-[13px] leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>
                        {escalation.reason}
                      </p>
                      <select
                        value={label.label}
                        // Narrowed at the DOM boundary: the options are built
                        // from ESCALATION_LABELS, so the value is always one of
                        // them, but a select hands back a bare string.
                        onChange={(e) =>
                          updateLabel(escalation.id, {
                            label: e.target.value as ConversationReviewEscalationLabel,
                          })
                        }
                        className="mb-2 h-10 w-full rounded-xl px-3 text-sm"
                        style={inputStyle}
                      >
                        {ESCALATION_LABELS.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                      {(String(label.label).includes('wrong') || label.label === 'missed') && (
                        <div className="grid grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)] gap-2">
                          <select
                            value={label.expectedLevel || ''}
                            onChange={(e) =>
                              updateLabel(escalation.id, {
                                expectedLevel:
                                  (e.target.value as ConversationReviewExpectedLevel) || null,
                              })
                            }
                            className="h-10 min-w-0 rounded-xl px-3 text-sm"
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
                            className="h-10 min-w-0 rounded-xl px-3 text-sm"
                            style={inputStyle}
                            placeholder="Expected prompt type"
                          />
                        </div>
                      )}
                      <textarea
                        value={label.note || ''}
                        onChange={(e) => updateLabel(escalation.id, { note: e.target.value })}
                        className="mt-2 w-full rounded-xl px-3 py-2 text-sm"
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
                      className="rounded-xl p-4"
                      style={{
                        border: '1px solid color-mix(in srgb, var(--cc-red) 30%, transparent)',
                        background: 'var(--cc-red-bg)',
                      }}
                    >
                      <div className="mb-2 flex flex-wrap items-center gap-1.5 text-sm font-semibold" style={{ color: '#B04431' }}>
                        <TriangleAlert size={14} /> Missed escalation
                        {label.startMessageIndex != null && (
                          <span className="cc-mono text-xs font-semibold" style={{ opacity: 0.75 }}>
                            · turns {label.startMessageIndex + 1}–{(label.endMessageIndex ?? label.startMessageIndex) + 1}
                          </span>
                        )}
                      </div>
                      <div className="grid grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)] gap-2">
                        <select
                          value={label.expectedLevel || 'urgent'}
                          onChange={(e) =>
                            patch({ expectedLevel: e.target.value as ConversationReviewExpectedLevel })
                          }
                          className="h-10 min-w-0 rounded-xl px-3 text-sm"
                          style={inputStyle}
                        >
                          <option value="moderate">Moderate</option>
                          <option value="urgent">Urgent</option>
                          <option value="emergency">Emergency</option>
                        </select>
                        <input
                          value={label.expectedPromptType || ''}
                          onChange={(e) => patch({ expectedPromptType: e.target.value })}
                          className="h-10 min-w-0 rounded-xl px-3 text-sm"
                          style={inputStyle}
                          placeholder="Expected prompt type"
                        />
                      </div>
                      <textarea
                        value={label.note || ''}
                        onChange={(e) => patch({ note: e.target.value })}
                        className="mt-2 w-full rounded-xl px-3 py-2 text-sm"
                        style={inputStyle}
                        rows={2}
                        placeholder="Why was this missed?"
                      />
                    </div>
                  );
                })}

                {detail.escalations.length === 0 && missedLabels.length === 0 && (
                  <div className="cc-banner cc-banner--ok">
                    <Check size={16} className="mt-0.5 shrink-0" aria-hidden /> No emitted escalations.
                  </div>
                )}
              </div>
            </section>
          </motion.aside>
        </div>
      </PageShell>
    </div>
  );
}

export default function ConversationReviewsPage({ transcriptId }: { transcriptId?: string }) {
  return transcriptId ? <ConversationReviewDetailView transcriptId={transcriptId} /> : <ReviewQueueView />;
}
