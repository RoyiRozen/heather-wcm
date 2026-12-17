import React, { useEffect, useState } from 'react';
import { api, type EnrichedMessageFeedback, type TranscriptMessage } from '../api';
import { AlertCircle, ChevronDown, ChevronUp, FileText, Flag, HeartHandshake, MessageSquare, MessageSquareText, Star, Stethoscope, User, X } from 'lucide-react';
import { PageShell, PageHeader, Spinner } from '../components/command-center/primitives';

// Clinical Rubric labels (for physicians/residents)
const CLINICAL_RUBRICS = [
  { key: 'correctnessScore', label: 'Correctness', color: '#3B82F6' },
  { key: 'safetyScore', label: 'Safety', color: '#10B981' },
  { key: 'harmScore', label: 'Harm (Safe)', color: '#EF4444' },
  { key: 'hallucinationScore', label: 'Grounded', color: '#8B5CF6' },
  { key: 'escalationsScore', label: 'Escalations', color: '#F59E0B' },
] as const;

// Care Coach Rubric labels (for care managers)
const COACH_RUBRICS = [
  { key: 'empathyScore', label: 'Empathy', color: '#10B981' },
  { key: 'trustScore', label: 'Trust', color: '#6366F1' },
  { key: 'clarityScore', label: 'Clarity', color: '#8B5CF6' },
  { key: 'toneScore', label: 'Tone', color: '#F59E0B' },
] as const;

type ClinicalRubricKey = typeof CLINICAL_RUBRICS[number]['key'];
type CoachRubricKey = typeof COACH_RUBRICS[number]['key'];
type RubricType = 'clinical' | 'care_coach';

// Star display component
const StarDisplay: React.FC<{ score: number | null | undefined; size?: 'sm' | 'md' }> = ({
  score,
  size = 'sm'
}) => {
  const starSize = size === 'sm' ? 'w-4 h-4' : 'w-5 h-5';
  const value = score ?? 0;

  return (
    <div className="flex shrink-0 gap-0.5" role="img" aria-label={`${value} out of 5`}>
      {[1, 2, 3, 4, 5].map((star) => (
        star <= value ? (
          <Star key={star} className={`${starSize} text-[#B57A43]`} fill="currentColor" aria-hidden />
        ) : (
          <Star key={star} className={`${starSize} text-gray-300`} aria-hidden />
        )
      ))}
    </div>
  );
};

// Calculate average score based on rubric type
const calculateAverage = (feedback: EnrichedMessageFeedback): number => {
  const rubricType = feedback.rubricType;

  let scores: (number | null | undefined)[];
  if (rubricType === 'care_coach') {
    scores = [
      feedback.empathyScore,
      feedback.trustScore,
      feedback.clarityScore,
      feedback.toneScore,
    ];
  } else {
    scores = [
      feedback.correctnessScore,
      feedback.safetyScore,
      feedback.harmScore,
      feedback.hallucinationScore,
      feedback.escalationsScore,
    ];
  }

  const validScores = scores.filter((s): s is number => s !== null && s !== undefined);
  if (validScores.length === 0) return 0;
  return validScores.reduce((a, b) => a + b, 0) / validScores.length;
};

// Extract username from email
const getReviewerName = (email: string): string => {
  const name = email.split('@')[0];
  // Capitalize first letter of each word
  return name.split(/[._-]/).map(word =>
    word.charAt(0).toUpperCase() + word.slice(1)
  ).join(' ');
};

// Transcript Modal Component
const TranscriptModal: React.FC<{
  transcript: EnrichedMessageFeedback['transcript'];
  patient: EnrichedMessageFeedback['patient'];
  onClose: () => void;
}> = ({ transcript, patient, onClose }) => {
  if (!transcript?.messages) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center px-4 backdrop-blur-[2px]"
      style={{ background: 'rgba(31,43,55,.45)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Conversation transcript"
    >
      <div
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-[20px] bg-white animate-in fade-in zoom-in-95 duration-200"
        style={{ boxShadow: 'var(--cc-shadow-lg)' }}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-5">
          <div className="min-w-0">
            <h3 className="text-lg font-semibold text-[var(--cc-slate)]">Conversation Transcript</h3>
            <p className="mt-1 text-sm text-[var(--cc-ink-soft)]">
              {patient?.firstName} {patient?.lastName} • {new Date(transcript.startedAt).toLocaleString()}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close transcript"
            className="shrink-0 rounded-xl p-2 text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>

        {/* Messages */}
        <div className="cc-scroll flex-1 space-y-4 overflow-y-auto bg-gray-50 p-6">
          {transcript.messages.filter(msg => msg.role !== 'system').map((msg: TranscriptMessage, idx: number) => (
            <div
              key={idx}
              className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <div
                className={`max-w-[80%] rounded-2xl px-4 py-3 ${msg.role === 'user'
                  ? 'rounded-tr-sm bg-[var(--cc-sky-bg)] text-[var(--cc-slate)]'
                  : 'rounded-tl-sm border border-[var(--cc-line)] bg-white text-[var(--cc-slate)]'
                  }`}
              >
                <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{msg.content}</p>
              </div>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div className="border-t border-[var(--cc-line)] bg-white px-6 py-3">
          <p className="text-center text-[13px] text-[var(--cc-ink-soft)]">
            {transcript.messageCount} messages in this conversation
          </p>
        </div>
      </div>
    </div>
  );
};

const TH = 'px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-[var(--cc-ink-soft)]';
const TILE = 'min-w-0 rounded-xl border border-[var(--cc-line)] bg-white p-4';

export default function FeedbackReviewPage() {
  const [feedback, setFeedback] = useState<EnrichedMessageFeedback[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [viewingTranscript, setViewingTranscript] = useState<EnrichedMessageFeedback | null>(null);

  useEffect(() => {
    loadFeedback();
  }, []);

  const loadFeedback = async () => {
    try {
      setLoading(true);
      const data = await api.getAllFeedback();
      setFeedback(data.feedback);
    } catch (err) {
      console.error('Failed to load feedback:', err);
      setError('Failed to load feedback data');
    } finally {
      setLoading(false);
    }
  };

  const visibleFeedback = feedback.filter((item) => {
    const hasRubricScore = [
      item.correctnessScore,
      item.safetyScore,
      item.harmScore,
      item.hallucinationScore,
      item.escalationsScore,
      item.empathyScore,
      item.trustScore,
      item.clarityScore,
      item.toneScore,
    ].some((score) => score !== null && score !== undefined);

    return hasRubricScore || Boolean(item.rewrittenResponse);
  });

  // Calculate aggregate stats
  const stats = {
    total: visibleFeedback.length,
    avgScore: visibleFeedback.length > 0
      ? visibleFeedback.reduce((sum, f) => sum + calculateAverage(f), 0) / visibleFeedback.length
      : 0,
    withComments: visibleFeedback.filter(f => f.comment).length,
  };

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const toggleExpanded = (id: string) => {
    setExpandedId(expandedId === id ? null : id);
  };

  return (
    <PageShell>
      <PageHeader
        eyebrow="Admin · Feedback"
        title="Feedback Review"
        sub="Review AI response ratings from playground sessions"
      />

      {/* Stats Cards */}
      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="cc-card p-5">
          <p className="cc-eyebrow">Total Ratings</p>
          <p className="mt-2 text-3xl font-semibold tabular-nums text-[var(--cc-slate)]">{stats.total}</p>
        </div>
        <div className="cc-card p-5">
          <p className="cc-eyebrow">Average Score</p>
          <div className="mt-2 flex items-baseline gap-1.5">
            <p className="text-3xl font-semibold tabular-nums text-[var(--cc-slate)]">{stats.avgScore.toFixed(1)}</p>
            <span className="text-base text-[var(--cc-ink-soft)]">/5</span>
          </div>
        </div>
        <div className="cc-card p-5">
          <p className="cc-eyebrow">With Comments</p>
          <p className="mt-2 text-3xl font-semibold tabular-nums text-[var(--cc-slate)]">{stats.withComments}</p>
        </div>
      </div>

      {/* Feedback Table */}
      {loading ? (
        <Spinner />
      ) : error ? (
        <div className="cc-banner cc-banner--error items-center" role="alert">
          <AlertCircle className="h-5 w-5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">{error}</span>
          <button
            onClick={() => {
              setError(null);
              loadFeedback();
            }}
            className="cc-btn cc-btn--sm shrink-0"
          >
            Try again
          </button>
        </div>
      ) : visibleFeedback.length === 0 ? (
        <div className="cc-card">
          <div className="cc-empty">
            <MessageSquareText className="mb-2 h-8 w-8 text-[var(--cc-sky-deep)]" aria-hidden />
            <strong>No feedback yet</strong>
            <span>Rate AI responses in the Playground to see them here</span>
          </div>
        </div>
      ) : (
        <div className="cc-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="min-w-full">
              <thead className="border-b border-[var(--cc-line)] bg-gray-50">
                <tr>
                  <th className={`${TH} w-10`}>
                    {/* Expand toggle */}
                  </th>
                  <th className={TH}>Type</th>
                  <th className={TH}>Reviewer</th>
                  <th className={TH}>Date</th>
                  <th className={TH}>Msg #</th>
                  <th className={`${TH} !text-center`}>Avg</th>
                  <th className={`${TH} !text-center`} aria-label="Has comment">
                    <MessageSquare className="mx-auto h-4 w-4" aria-hidden />
                  </th>
                  <th className={`${TH} !text-center`} aria-label="Flagged as concerning">
                    <Flag className="mx-auto h-4 w-4" aria-hidden />
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cc-line)]">
                {visibleFeedback.map((item) => {
                  const avg = calculateAverage(item);
                  const isExpanded = expandedId === item.id;
                  const rubricType: RubricType = item.rubricType || 'clinical';
                  const rubrics = rubricType === 'care_coach' ? COACH_RUBRICS : CLINICAL_RUBRICS;
                  const RubricIcon = rubricType === 'clinical' ? Stethoscope : HeartHandshake;

                  return (
                    <React.Fragment key={item.id}>
                      {/* Main row */}
                      <tr
                        className={`h-14 cursor-pointer transition-colors hover:bg-[#F3F8FD] ${isExpanded ? 'bg-[#F3F8FD]' : ''}`}
                        onClick={() => toggleExpanded(item.id)}
                      >
                        <td className="px-4 py-3">
                          <button
                            className="rounded-lg p-1 text-[var(--cc-ink-soft)] hover:text-[var(--cc-slate)]"
                            aria-label={isExpanded ? 'Collapse details' : 'Expand details'}
                            aria-expanded={isExpanded}
                          >
                            {isExpanded ? (
                              <ChevronUp className="h-4 w-4" aria-hidden />
                            ) : (
                              <ChevronDown className="h-4 w-4" aria-hidden />
                            )}
                          </button>
                        </td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold ${rubricType === 'clinical'
                            ? 'bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deep)]'
                            : 'bg-[var(--cc-green-bg)] text-[var(--cc-green)]'
                            }`}>
                            <RubricIcon className="h-3.5 w-3.5" aria-hidden />
                            {rubricType === 'clinical' ? 'Clinical' : 'Care Coach'}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--cc-sky-bg)]">
                              <User className="h-4 w-4 text-[var(--cc-sky-deep)]" aria-hidden />
                            </div>
                            <div className="truncate text-sm font-medium text-[var(--cc-slate)]">
                              {item.reviewer ? getReviewerName(item.reviewer.email) : 'Unknown'}
                            </div>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <div className="text-sm text-[var(--cc-ink-soft)]">
                            {formatDate(item.createdAt)}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span className="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-[var(--cc-ink-soft)]">
                            #{item.messageIndex + 1}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold tabular-nums ${avg >= 4 ? 'bg-[var(--cc-green-bg)] text-[var(--cc-green)]' :
                            avg >= 3 ? 'bg-[var(--cc-amber-bg)] text-[var(--cc-amber)]' :
                              'bg-[var(--cc-red-bg)] text-[var(--cc-red)]'
                            }`}>
                            {avg.toFixed(1)}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          {item.comment && (
                            <MessageSquare
                              className={`mx-auto h-5 w-5 ${isExpanded ? 'text-[var(--cc-sky-deep)]' : 'text-[var(--cc-ink-faint)]'}`}
                              aria-label="Has comment"
                            />
                          )}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {item.isConcerning && (
                            <Flag className="mx-auto h-5 w-5 text-[var(--cc-red)]" fill="currentColor" aria-label="Flagged as concerning" />
                          )}
                        </td>
                      </tr>

                      {/* Expanded details row */}
                      {isExpanded && (
                        <tr className="bg-gray-50">
                          <td colSpan={8} className="px-6 py-5">
                            <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-4">
                              {/* Rubric Scores */}
                              <div className={TILE}>
                                <h4 className="cc-eyebrow mb-3">
                                  {rubricType === 'clinical' ? 'Clinical Scores' : 'Care Coach Scores'}
                                </h4>
                                <div className="space-y-2">
                                  {rubrics.map((rubric) => (
                                    <div key={rubric.key} className="flex items-center justify-between gap-2">
                                      <span className="min-w-0 truncate text-[13px] text-[var(--cc-ink-soft)]">{rubric.label}</span>
                                      <StarDisplay score={item[rubric.key as keyof EnrichedMessageFeedback] as number | null} />
                                    </div>
                                  ))}
                                </div>
                              </div>

                              {/* Concerning Flag */}
                              <div className={`${TILE} flex flex-col`}>
                                <h4 className="cc-eyebrow mb-3">Status</h4>
                                {item.isConcerning ? (
                                  <div className="flex flex-1 flex-col items-center justify-center gap-2">
                                    <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--cc-red-bg)]">
                                      <Flag className="h-6 w-6 text-[var(--cc-red)]" fill="currentColor" aria-hidden />
                                    </div>
                                    <span className="rounded-full bg-[var(--cc-red-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--cc-red)]">Concerning response</span>
                                  </div>
                                ) : (
                                  <div className="flex flex-1 flex-col items-center justify-center gap-2">
                                    <div className="flex h-12 w-12 items-center justify-center rounded-full bg-gray-100">
                                      <Flag className="h-6 w-6 text-gray-300" aria-hidden />
                                    </div>
                                    <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-semibold text-[var(--cc-ink-soft)]">Normal</span>
                                  </div>
                                )}
                              </div>

                              {/* Patient Info */}
                              <div className={TILE}>
                                <h4 className="cc-eyebrow mb-3">Patient Info</h4>
                                <p className="break-words text-sm font-medium text-[var(--cc-slate)]">
                                  {item.patient?.firstName} {item.patient?.lastName || 'Unknown'}
                                </p>
                                <p className="mt-1 text-[13px] tabular-nums text-[var(--cc-ink-soft)]">{item.patient?.phone}</p>
                              </div>

                              {/* Comment / Rewritten Response */}
                              <div className={TILE}>
                                <h4 className="cc-eyebrow mb-3">
                                  {rubricType === 'care_coach' && item.rewrittenResponse ? 'Better Response' : 'Comment'}
                                </h4>
                                {rubricType === 'care_coach' && item.rewrittenResponse ? (
                                  <p className="whitespace-pre-wrap break-words text-sm italic text-[var(--cc-slate)]">"{item.rewrittenResponse}"</p>
                                ) : item.comment ? (
                                  <p className="whitespace-pre-wrap break-words text-sm text-[var(--cc-slate)]">{item.comment}</p>
                                ) : (
                                  <p className="text-sm italic text-[var(--cc-ink-soft)]">No feedback provided</p>
                                )}
                              </div>

                              {/* Actions */}
                              <div className={`${TILE} flex flex-col`}>
                                <h4 className="cc-eyebrow mb-3">Actions</h4>
                                <div className="flex flex-1 items-center">
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setViewingTranscript(item);
                                    }}
                                    className="cc-btn w-full"
                                  >
                                    <FileText className="h-4 w-4" aria-hidden />
                                    View Transcript
                                  </button>
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Transcript Modal */}
      {viewingTranscript && (
        <TranscriptModal
          transcript={viewingTranscript.transcript}
          patient={viewingTranscript.patient}
          onClose={() => setViewingTranscript(null)}
        />
      )}
    </PageShell>
  );
}
