/**
 * One set of discharge papers a patient texted (FEATURE_DISCHARGE_PHOTOS): the
 * page photos, the status, whether the name matched, what Heather read from
 * the pages grouped by section, what was left out or ignored, the patient's
 * question, the follow-up text, and the care team's review.
 *
 * Review actions go through PATCH /api/discharge-photos/packets/:id/review
 * (the one writer server-side). Buttons are disabled while a request runs;
 * the card swaps in the packet the server returns (no optimistic update).
 * Status shows as a pill, never as a colored left stroke.
 */
import { useState, type ReactNode } from 'react';
import { MessageCircleQuestion, ShieldAlert, ShieldCheck, ShieldQuestion, TriangleAlert } from 'lucide-react';
import {
  reviewDischargePhotoPacket,
  type FactSection,
  type PacketFactView,
  type PacketView,
  type PhotoTone,
} from '../../api/discharge-photos';
import {
  DIRECTIVE_LABEL,
  DIRECTIVE_TONE,
  REVIEW_LABEL,
  REVIEW_NOTE_MAX_CHARS,
  REVIEW_TONE,
  SECTION_LABEL,
  SECTION_ORDER,
  STATUS_LABEL,
  STATUS_TONE,
  TONE_COLORS,
  chartConflictsFromPacket,
  correctionLinesFromDrafts,
  draftsFromPacket,
  formatPhotoTime,
  ignoredText,
  leftOutText,
  questionText,
  validateCorrection,
} from '../../lib/command-center/dischargePhotos';
import { BulletList, Section } from './DischargeDocumentCard';
import SecurePhoto from './SecurePhoto';
import { ActionButton } from './primitives';

const REVIEWABLE: ReadonlyArray<PacketView['status']> = ['ready', 'held', 'failed', 'needs_retake'];

function Pill({ tone, children }: { tone: PhotoTone; children: ReactNode }) {
  const colors = TONE_COLORS[tone];
  return (
    <span
      className="shrink-0 rounded-full font-semibold"
      style={{ color: colors.color, background: colors.bg, fontSize: 12, padding: '3px 10px', whiteSpace: 'nowrap' }}
    >
      {children}
    </span>
  );
}

function DirectivePill({ directive }: { directive: PacketFactView['directive'] }) {
  if (!directive) return null;
  const label = DIRECTIVE_LABEL[directive];
  const tone = DIRECTIVE_TONE[directive];
  if (!label || !tone) return null;
  return (
    <span
      className="cc-mono inline-flex shrink-0 items-center rounded-full font-bold"
      style={{
        color: tone.color,
        background: tone.bg,
        fontSize: 12,
        letterSpacing: '0.05em',
        padding: '2px 9px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </span>
  );
}

function FactList({ facts }: { facts: PacketFactView[] }) {
  const plain = facts.every((f) => !f.directive && !f.conflictNote);
  if (plain) return <BulletList items={facts.map((f) => f.text)} bullet="var(--cc-sky-deep)" />;
  return (
    <ul className="flex flex-col gap-2">
      {facts.map((fact) => (
        <li key={fact.id} className="min-w-0 text-sm leading-snug">
          <div className="flex items-start justify-between gap-3">
            <span className="min-w-0 break-words" style={{ color: 'var(--cc-ink)' }}>
              {fact.text}
            </span>
            <DirectivePill directive={fact.directive} />
          </div>
          {fact.conflictNote && (
            <div className="mt-0.5 flex gap-1.5 text-[13px]" style={{ color: 'var(--cc-amber)' }}>
              <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{fact.conflictNote}</span>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function IdentityLine({ packet }: { packet: PacketView }) {
  if (!packet.identity || !packet.identityLabel) return null;
  const Icon = packet.identity === 'matched' ? ShieldCheck : packet.identity === 'mismatch' ? ShieldAlert : ShieldQuestion;
  const color =
    packet.identity === 'matched' ? 'var(--cc-green)' : packet.identity === 'mismatch' ? 'var(--cc-red)' : 'var(--cc-ink-soft)';
  return (
    <p className="mt-2 flex items-center gap-1.5 text-[13px]" style={{ color }}>
      <Icon size={14} aria-hidden />
      {packet.identityLabel}
    </p>
  );
}

type Mode = 'idle' | 'correct' | 'reject';

export function DischargePhotoPacketCard({
  packet,
  onChanged,
  showPatient,
  patientName,
  onOpenPatient,
}: {
  packet: PacketView;
  onChanged: (updated: PacketView) => void;
  /** The review page shows whose papers these are. */
  showPatient?: boolean;
  patientName?: string;
  onOpenPatient?: (patientId: string) => void;
}) {
  const [mode, setMode] = useState<Mode>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<FactSection, string>>>({});
  const [conflicts, setConflicts] = useState<ReturnType<typeof chartConflictsFromPacket>>({});
  const [reason, setReason] = useState('');

  const statusTone = STATUS_TONE[packet.status] ?? packet.tone;
  const reviewTone = REVIEW_TONE[packet.review.status] ?? packet.review.tone;
  const canReview = REVIEWABLE.includes(packet.status) && packet.review.status !== 'rejected';
  const sent = formatPhotoTime(packet.createdAt);
  const followupAt = formatPhotoTime(packet.followup.lastFollowupAt);
  const reviewedAt = formatPhotoTime(packet.review.reviewedAt);

  const submit = async (body: Parameters<typeof reviewDischargePhotoPacket>[1]) => {
    setBusy(true);
    setError(null);
    try {
      const { packet: updated } = await reviewDischargePhotoPacket(packet.id, body);
      setMode('idle');
      setReason('');
      onChanged(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the review');
    } finally {
      setBusy(false);
    }
  };

  const startCorrect = () => {
    // Lines that differ from the chart are never prefilled: the reviewer retypes them on purpose.
    setDrafts(draftsFromPacket(packet));
    setConflicts(chartConflictsFromPacket(packet));
    setError(null);
    setMode('correct');
  };

  const saveCorrection = () => {
    const lines = correctionLinesFromDrafts(drafts);
    const check = validateCorrection(lines);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    void submit({ decision: 'corrected', lines });
  };

  const reject = () => {
    const note = reason.trim();
    if (!note) {
      setError('Add a short reason to reject these papers.');
      return;
    }
    void submit({ decision: 'rejected', note });
  };

  return (
    <article className="cc-card p-5" aria-label={`Discharge papers, ${STATUS_LABEL[packet.status] ?? packet.statusLabel}`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          {showPatient && patientName && (
            <button
              type="button"
              className="font-semibold underline-offset-2 hover:underline"
              style={{ fontSize: 15, color: 'var(--cc-ink)' }}
              onClick={() => onOpenPatient?.(packet.patientId)}
            >
              {patientName}
            </button>
          )}
          <p className="mt-0.5" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
            {packet.pageCount} page{packet.pageCount === 1 ? '' : 's'}
            {sent && ` · sent ${sent}`}
            {packet.requestedChannel === 'voice' && ' · asked for on a call'}
            {packet.requestedChannel === 'sms' && ' · asked for by text'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Pill tone={statusTone}>{STATUS_LABEL[packet.status] ?? packet.statusLabel}</Pill>
          <Pill tone={reviewTone}>{REVIEW_LABEL[packet.review.status] ?? packet.review.label}</Pill>
        </div>
      </div>

      <IdentityLine packet={packet} />

      {packet.pages.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-3">
          {packet.pages.map((page, index) => (
            <div key={page.mediaId} className="flex flex-col gap-1">
              <SecurePhoto mediaId={page.mediaId} alt={`Page ${page.pageNumber ?? index + 1} of the discharge papers`} />
              <span className="text-[12px]" style={{ color: 'var(--cc-ink-soft)' }}>
                Page {page.pageNumber ?? index + 1}
              </span>
              {page.failureLabel && (
                <span className="text-[12px]" style={{ color: 'var(--cc-ink-soft)', maxWidth: 96 }}>
                  {page.failureLabel}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {packet.pendingQuestion && (
        <p className="mt-4 flex gap-2 text-sm leading-snug" style={{ color: 'var(--cc-ink)' }}>
          <MessageCircleQuestion size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
          <span className="min-w-0 break-words">{questionText(packet.pendingQuestion)}</span>
        </p>
      )}

      {mode !== 'correct' && packet.sections.length > 0 && (
        <div className="mt-4">
          {packet.sections.map((group, index) => (
            <Section key={group.section} label={SECTION_LABEL[group.section] ?? group.label} first={index === 0}>
              <FactList facts={group.facts} />
            </Section>
          ))}
        </div>
      )}

      {(packet.droppedUnverified > 0 || packet.suspiciousDropped > 0) && (
        <ul className="mt-3 flex flex-col gap-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          {packet.droppedUnverified > 0 && <li>{leftOutText(packet.droppedUnverified)}</li>}
          {packet.suspiciousDropped > 0 && <li>{ignoredText(packet.suspiciousDropped)}</li>}
        </ul>
      )}

      {(packet.followup.label || packet.review.status !== 'unreviewed') && (
        <div className="mt-3 flex flex-col gap-1 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
          {packet.followup.label && (
            <p>
              Follow-up: {packet.followup.label}
              {followupAt && ` · ${followupAt}`}
            </p>
          )}
          {packet.review.status !== 'unreviewed' && (
            <p>
              {REVIEW_LABEL[packet.review.status] ?? packet.review.label}
              {packet.review.reviewerName && ` by ${packet.review.reviewerName}`}
              {reviewedAt && ` · ${reviewedAt}`}
              {packet.review.note && `. Note: ${packet.review.note}`}
            </p>
          )}
        </div>
      )}

      {mode === 'correct' && (
        <div className="mt-4 flex flex-col gap-3">
          <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
            One line per item, as written on the papers. Leave a section empty to drop it. A medicine keeps its note at
            the end, like "(stop taking)"; keep it or change it. Lines that differ from the chart are not filled in;
            type one in only if you mean it.
          </p>
          {SECTION_ORDER.map((section) => {
            const sectionConflicts = conflicts[section] ?? [];
            return (
              <div key={section} className="flex flex-col gap-1">
                <label className="flex flex-col gap-1">
                  <span className="cc-eyebrow">{SECTION_LABEL[section]}</span>
                  <textarea
                    value={drafts[section] ?? ''}
                    onChange={(event) => setDrafts((prev) => ({ ...prev, [section]: event.target.value }))}
                    rows={section === 'medication' || section === 'warning_sign' || section === 'instruction' ? 3 : 1}
                    disabled={busy}
                    className="w-full rounded-lg p-2 text-sm"
                    style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-ink)' }}
                  />
                </label>
                {sectionConflicts.length > 0 && (
                  <ul className="flex flex-col gap-1" aria-label={`${SECTION_LABEL[section]} not filled in`}>
                    {sectionConflicts.map((item) => (
                      <li key={item.id} className="min-w-0 text-[13px] leading-snug">
                        <span className="break-words" style={{ color: 'var(--cc-ink-soft)' }}>
                          {item.text}
                        </span>
                        <span className="mt-0.5 flex gap-1.5" style={{ color: 'var(--cc-amber)' }}>
                          <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
                          <span className="min-w-0 break-words">{item.note}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}

      {mode === 'reject' && (
        <label className="mt-4 flex flex-col gap-1">
          <span className="cc-eyebrow">Reason</span>
          <textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={REVIEW_NOTE_MAX_CHARS}
            rows={2}
            disabled={busy}
            className="w-full rounded-lg p-2 text-sm"
            style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-ink)' }}
          />
        </label>
      )}

      {error && (
        <p role="alert" className="mt-3 text-[13px]" style={{ color: 'var(--cc-red)' }}>
          {error}
        </p>
      )}

      {canReview && (
        <div className="mt-4 flex flex-wrap gap-2">
          {mode === 'idle' && (
            <>
              {packet.review.status === 'unreviewed' && (
                <ActionButton variant="primary" disabled={busy} onClick={() => void submit({ decision: 'reviewed' })}>
                  Mark reviewed
                </ActionButton>
              )}
              <ActionButton disabled={busy} onClick={startCorrect}>
                Correct
              </ActionButton>
              <ActionButton
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setMode('reject');
                }}
              >
                Reject
              </ActionButton>
            </>
          )}
          {mode === 'correct' && (
            <>
              <ActionButton variant="primary" disabled={busy} onClick={saveCorrection}>
                Save correction
              </ActionButton>
              <ActionButton disabled={busy} onClick={() => setMode('idle')}>
                Cancel
              </ActionButton>
            </>
          )}
          {mode === 'reject' && (
            <>
              <ActionButton variant="danger" disabled={busy || !reason.trim()} onClick={reject}>
                Reject papers
              </ActionButton>
              <ActionButton disabled={busy} onClick={() => setMode('idle')}>
                Cancel
              </ActionButton>
            </>
          )}
        </div>
      )}
    </article>
  );
}

export default DischargePhotoPacketCard;
