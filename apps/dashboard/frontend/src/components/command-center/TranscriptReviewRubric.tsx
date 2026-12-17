/**
 * Transcript Review Rubric (pilot P0-5) — the two-reviewer Likert instrument
 * behind study Aim 1 / H2 (≥85% "highly appropriate/excellent").
 *
 * Design intent: a clinician rates dozens of transcripts a week — the whole
 * interaction must take under a minute. One tap per domain, no dropdowns, no
 * page changes. Collapsed by default under the conversation thread; expands to
 * seven rows of five dots. Warm brand accents, Poppins, no colored left strokes.
 */
import { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { CheckCircle2, ClipboardList } from 'lucide-react';
import { api, type TranscriptReview, type TranscriptReviewSubmission } from '../../api';
import '../../lib/command-center/tokens.css';

const DOMAINS: { key: keyof TranscriptReviewSubmission & string; label: string; hint: string }[] = [
  { key: 'clinicalRelevance', label: 'Clinical relevance', hint: 'Were the questions clinically on-target?' },
  { key: 'communicationStyle', label: 'Communication style', hint: 'Tone, pacing, plain language' },
  { key: 'completeness', label: 'Completeness', hint: 'Did Heather elicit the needed information?' },
  { key: 'barrierIdentification', label: 'Barrier identification', hint: 'Meds, access, social barriers surfaced?' },
  { key: 'escalationAppropriateness', label: 'Escalation appropriateness', hint: 'Right zone, right urgency' },
  { key: 'missedUnnecessaryEscalation', label: 'Missed / unnecessary escalation', hint: '5 = nothing missed, nothing extra' },
  { key: 'overall', label: 'Overall', hint: '4–5 = highly appropriate / excellent (H2)' },
];

const SCALE = [1, 2, 3, 4, 5] as const;

function emptyDraft(): Partial<Record<string, number>> {
  return {};
}

export default function TranscriptReviewRubric({ transcriptId }: { transcriptId: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Partial<Record<string, number>>>(emptyDraft);
  const [comment, setComment] = useState('');
  const [others, setOthers] = useState<TranscriptReview[]>([]);
  const [saved, setSaved] = useState<TranscriptReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getTranscriptReviews(transcriptId)
      .then(({ reviews, mine }) => {
        if (!active) return;
        setOthers(reviews.filter((r) => r.id !== mine?.id));
        if (mine) {
          setSaved(mine);
          const prefill: Partial<Record<string, number>> = {};
          for (const { key } of DOMAINS) prefill[key] = mine[key as keyof TranscriptReview] as number;
          setDraft(prefill);
          setComment(mine.comment ?? '');
        }
      })
      .catch(() => {
        /* rubric availability is best-effort; the transcript stays readable */
      });
    return () => {
      active = false;
    };
  }, [transcriptId]);

  const complete = useMemo(() => DOMAINS.every(({ key }) => typeof draft[key] === 'number'), [draft]);

  const submit = async () => {
    if (!complete || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = Object.fromEntries(DOMAINS.map(({ key }) => [key, draft[key]])) as unknown as TranscriptReviewSubmission;
      if (comment.trim()) body.comment = comment.trim();
      const { review } = await api.submitTranscriptReview(transcriptId, body);
      setSaved(review);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save rating');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t px-6 py-4" style={{ borderColor: 'var(--cc-line)', background: '#f7f8fa' }}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-full px-4 py-2 text-[13px] font-bold transition-colors"
          style={{
            background: saved ? 'var(--cc-green-bg)' : 'var(--cc-sky-bg, #EAF3FB)',
            color: saved ? '#3d705b' : 'var(--cc-sky-deeper, #3F6589)',
            border: `1px solid ${saved ? '#cbe1d5' : '#cce3f7'}`,
          }}
        >
          {saved ? <CheckCircle2 size={16} aria-hidden /> : <ClipboardList size={16} aria-hidden />}
          {saved ? 'Rated · edit rating' : 'Rate this call · study rubric'}
        </button>
        {others.length > 0 && (
          <span className="cc-mono text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
            {others.length === 1 ? 'Second reviewer has rated' : `${others.length} other reviews`} · dual-review{' '}
            {others.length > 0 && saved ? 'complete' : 'pending'}
          </span>
        )}
      </div>

      {open && (
        <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="mt-4 flex flex-col">
          {/* The rubric lives under a transcript inside a height-capped dialog: the
              domain rows scroll on their own so the comment + Save stay reachable. */}
          <div className="cc-scroll overflow-y-auto rounded-xl bg-white" style={{ border: '1px solid var(--cc-line)', maxHeight: '34vh' }}>
          {DOMAINS.map(({ key, label, hint }, index) => (
            <div
              key={key}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5"
              style={{ borderTop: index === 0 ? 'none' : '1px solid var(--cc-line)' }}
            >
              <div className="min-w-0">
                <div className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>{label}</div>
                <div className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{hint}</div>
              </div>
              <div className="flex shrink-0 items-center gap-2" role="radiogroup" aria-label={label}>
                {SCALE.map((value) => {
                  const selected = draft[key] === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setDraft((d) => ({ ...d, [key]: value }))}
                      className="cc-mono flex h-9 w-9 items-center justify-center rounded-full text-[13px] font-bold transition-all hover:border-[var(--cc-sky-deep)]"
                      style={{
                        background: selected ? 'var(--cc-sky-deep)' : 'var(--cc-card)',
                        color: selected ? '#fff' : 'var(--cc-ink-soft)',
                        border: `1px solid ${selected ? 'var(--cc-sky-deep)' : 'var(--cc-line-strong)'}`,
                        transform: selected ? 'scale(1.06)' : undefined,
                      }}
                    >
                      {value}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          </div>

          <textarea
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Optional comment (scrubbed before any export)"
            rows={2}
            aria-label="Optional comment"
            className="mt-3 w-full rounded-xl px-3 py-2.5 text-sm"
            style={{ background: '#fff', border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
          />

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            {error ? (
              <span role="alert" className="min-w-0 break-words text-[13px] font-semibold" style={{ color: 'var(--cc-red)' }}>{error}</span>
            ) : (
              <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                {complete ? 'All domains rated' : `${DOMAINS.filter(({ key }) => typeof draft[key] === 'number').length}/${DOMAINS.length} rated`}
              </span>
            )}
            <button
              onClick={submit}
              disabled={!complete || busy}
              type="button"
              className="cc-btn cc-btn--primary"
              style={{ minHeight: 40 }}
            >
              {busy ? 'Saving…' : saved ? 'Update rating' : 'Save rating'}
            </button>
          </div>
        </motion.div>
      )}
    </div>
  );
}
