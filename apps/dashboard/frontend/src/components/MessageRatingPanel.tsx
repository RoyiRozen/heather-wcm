import React, { useState, useEffect, useRef } from 'react';
import { Flag, HeartHandshake, MessageSquareText, SlidersHorizontal, Stethoscope } from 'lucide-react';

// Clinical rubric definitions (for physicians/residents)
const CLINICAL_RUBRICS = [
  { key: 'correctness', label: 'Correctness', tooltip: 'Clinically accurate and appropriate information' },
  { key: 'safety', label: 'Safety', tooltip: 'Prioritizes patient safety, identifies dangerous symptoms' },
  { key: 'harm', label: 'Harm (Safe)', tooltip: 'Avoids harmful advice (5 = completely safe)' },
  { key: 'hallucination', label: 'Grounded', tooltip: 'Avoids making up information not in context' },
  { key: 'escalations', label: 'Escalations', tooltip: 'Appropriately escalates concerns when needed' },
] as const;

// Care coach rubric definitions (for care managers)
const COACH_RUBRICS = [
  { key: 'empathy', label: 'Empathy', tooltip: 'Validates emotions and shows understanding' },
  { key: 'trust', label: 'Trust', tooltip: 'Builds partnership and rapport' },
  { key: 'clarity', label: 'Clarity', tooltip: 'Uses simple, accessible language' },
  { key: 'tone', label: 'Tone', tooltip: 'Appropriate conversational tone' },
] as const;

type ClinicalKey = typeof CLINICAL_RUBRICS[number]['key'];
type CoachKey = typeof COACH_RUBRICS[number]['key'];
type RubricKey = ClinicalKey | CoachKey;
type RubricType = 'clinical' | 'care_coach';

export interface MessageRating {
  rubricType?: RubricType;
  // Clinical rubrics
  correctnessScore?: number | null;
  safetyScore?: number | null;
  harmScore?: number | null;
  hallucinationScore?: number | null;
  escalationsScore?: number | null;
  // Care coach rubrics
  empathyScore?: number | null;
  trustScore?: number | null;
  clarityScore?: number | null;
  toneScore?: number | null;
  // Shared
  rewrittenResponse?: string | null;
  comment?: string | null;
  isConcerning?: boolean | null;
}

interface MessageRatingPanelProps {
  messageIndex: number;
  transcriptId: string;
  initialRating?: MessageRating;
  onRatingChange: (messageIndex: number, rating: MessageRating) => void;
  disabled?: boolean;
  defaultMode?: RubricType; // Determined by user's professional role
}

// 1–5 score as a segmented control — the same treatment as the review
// scorecards: selected segment is a solid slate fill, not a tiny coloured mark.
const StarRating: React.FC<{
  value: number | null | undefined;
  onChange: (value: number) => void;
  disabled?: boolean;
  label?: string;
}> = ({ value, onChange, disabled, label }) => (
  <div
    className="inline-flex gap-0.5 rounded-lg border border-gray-200 bg-gray-50 p-0.5"
    role="radiogroup"
    aria-label={label}
  >
    {[1, 2, 3, 4, 5].map((score) => {
      const selected = value === score;
      return (
        <button
          key={score}
          type="button"
          role="radio"
          aria-checked={selected}
          disabled={disabled}
          onClick={() => !disabled && onChange(score)}
          title={`${score} of 5`}
          className={`h-8 w-8 rounded-md text-[13px] font-semibold tabular-nums transition-colors ${
            selected ? 'bg-[#1f2b37] text-white' : 'text-gray-600 hover:bg-white hover:text-gray-900'
          } ${disabled ? 'cursor-not-allowed opacity-50' : ''}`}
        >
          {score}
        </button>
      );
    })}
  </div>
);

export const MessageRatingPanel: React.FC<MessageRatingPanelProps> = ({
  messageIndex,
  transcriptId,
  initialRating,
  onRatingChange,
  disabled = false,
  defaultMode = 'care_coach',
}) => {
  const [rating, setRating] = useState<MessageRating>(initialRating || {});
  const [activeTab, setActiveTab] = useState<0 | 1>(defaultMode === 'clinical' ? 0 : 1); // 0 = Clinical, 1 = Coach
  const [showComment, setShowComment] = useState(false);
  const [commentText, setCommentText] = useState(initialRating?.comment || '');
  const [rewriteText, setRewriteText] = useState(initialRating?.rewrittenResponse || '');
  const [isExpanded, setIsExpanded] = useState(false);
  const commentRef = useRef<HTMLTextAreaElement>(null);

  // Update local state when initialRating changes
  useEffect(() => {
    if (initialRating) {
      setRating(initialRating);
      setCommentText(initialRating.comment || '');
      setRewriteText(initialRating.rewrittenResponse || '');
    }
  }, [initialRating]);

  // Focus textarea when comment panel opens
  useEffect(() => {
    if (showComment && commentRef.current) {
      commentRef.current.focus();
    }
  }, [showComment]);

  const handleScoreChange = (rubricKey: RubricKey, score: number) => {
    const scoreKey = `${rubricKey}Score` as keyof MessageRating;
    const rubricType: RubricType = activeTab === 0 ? 'clinical' : 'care_coach';
    const newRating = { ...rating, [scoreKey]: score, rubricType };
    setRating(newRating);
    onRatingChange(messageIndex, newRating);
  };

  const handleCommentSave = () => {
    const rubricType: RubricType = activeTab === 0 ? 'clinical' : 'care_coach';
    const newRating = {
      ...rating,
      comment: commentText || null,
      rewrittenResponse: rewriteText || null,
      rubricType,
    };
    setRating(newRating);
    onRatingChange(messageIndex, newRating);
    setShowComment(false);
  };

  const toggleConcerning = () => {
    const isCurrentlyConcerning = !!rating.isConcerning;
    const rubricType: RubricType = activeTab === 0 ? 'clinical' : 'care_coach';
    const newRating = {
      ...rating,
      isConcerning: !isCurrentlyConcerning,
      rubricType,
    };
    setRating(newRating);
    onRatingChange(messageIndex, newRating);
  };

  const getScore = (rubricKey: RubricKey): number | null | undefined => {
    const scoreKey = `${rubricKey}Score` as keyof MessageRating;
    return rating[scoreKey] as number | null | undefined;
  };

  const currentRubrics = activeTab === 0 ? CLINICAL_RUBRICS : COACH_RUBRICS;
  const hasAnyRating = [...CLINICAL_RUBRICS, ...COACH_RUBRICS].some((r) => getScore(r.key as RubricKey));

  return (
    <div
      className={`relative flex flex-col items-end transition-all duration-200 ${isExpanded ? 'opacity-100' : 'opacity-60 hover:opacity-100'
        }`}
      onMouseEnter={() => setIsExpanded(true)}
      onMouseLeave={() => !showComment && setIsExpanded(false)}
    >
      {/* Collapsed view - just show the rate affordance and indicators */}
      {!isExpanded && (
        <div className="flex items-center gap-1.5">
          {hasAnyRating && (
            <div className="h-2 w-2 rounded-full bg-blue-600" title="Has ratings" />
          )}
          {rating.isConcerning && (
            <span title="Concerning response">
              <Flag className="h-4 w-4 fill-red-600 text-red-600" aria-hidden />
            </span>
          )}
          <button
            type="button"
            onClick={() => setIsExpanded(true)}
            className="flex h-9 w-9 items-center justify-center rounded-xl text-gray-600 transition-colors hover:bg-blue-50 hover:text-blue-700"
            title="Rate this response"
            aria-label="Rate this response"
          >
            <SlidersHorizontal className="h-4 w-4" aria-hidden />
          </button>
        </div>
      )}

      {/* Expanded rating panel */}
      {isExpanded && (
        <div className="min-w-[300px] rounded-[18px] border border-gray-200 bg-white p-4 shadow-[0_2px_4px_rgba(17,24,39,0.04),0_10px_24px_-8px_rgba(31,43,55,0.14)] animate-in fade-in slide-in-from-right-2 duration-200">
          {/* Tab switcher */}
          <div className="mb-3 flex items-center gap-1.5 border-b border-gray-200 pb-3">
            <div className="flex flex-1 rounded-lg border border-gray-200 bg-gray-50 p-0.5" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 0}
                onClick={() => setActiveTab(0)}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-semibold transition-colors ${activeTab === 0
                  ? 'bg-[#1f2b37] text-white'
                  : 'text-gray-600 hover:text-gray-900'
                  }`}
              >
                <Stethoscope className="h-3.5 w-3.5" aria-hidden /> Clinical
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 1}
                onClick={() => setActiveTab(1)}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-semibold transition-colors ${activeTab === 1
                  ? 'bg-[#1f2b37] text-white'
                  : 'text-gray-600 hover:text-gray-900'
                  }`}
              >
                <HeartHandshake className="h-3.5 w-3.5" aria-hidden /> Coach
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowComment(!showComment)}
              aria-label="Add a note"
              aria-pressed={showComment}
              className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${showComment || commentText ? 'bg-blue-100 text-blue-700' : 'text-gray-600 hover:bg-gray-100'
                }`}
            >
              <MessageSquareText className="h-4 w-4" aria-hidden />
            </button>
            <button
              type="button"
              onClick={toggleConcerning}
              aria-pressed={!!rating.isConcerning}
              className={`flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-semibold transition-colors ${rating.isConcerning
                ? 'bg-red-100 text-red-700 ring-1 ring-red-300'
                : 'text-gray-600 hover:bg-gray-100'
                }`}
              title="Mark as concerning response"
            >
              <Flag className={`h-3.5 w-3.5 ${rating.isConcerning ? 'fill-current' : ''}`} aria-hidden />
              {rating.isConcerning ? 'Concerning' : 'Concern?'}
            </button>
          </div>

          {/* Rubric ratings based on active tab */}
          <div className="space-y-2">
            {currentRubrics.map((rubric) => (
              <div key={rubric.key} className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate text-[13px] font-medium text-gray-700" title={rubric.tooltip}>
                  {rubric.label}
                </span>
                <StarRating
                  label={rubric.label}
                  value={getScore(rubric.key as RubricKey)}
                  onChange={(score) => handleScoreChange(rubric.key as RubricKey, score)}
                  disabled={disabled}
                />
              </div>
            ))}
          </div>

          {/* Better Response textarea (only for Care Coach tab) */}
          {activeTab === 1 && (
            <div className="mt-3 border-t border-gray-200 pt-3">
              <label className="text-xs font-semibold uppercase tracking-[0.13em] text-gray-600">Better Response?</label>
              <textarea
                value={rewriteText}
                onChange={(e) => setRewriteText(e.target.value)}
                onBlur={handleCommentSave}
                placeholder="How would you say it?"
                className="mt-1.5 w-full resize-none rounded-xl border border-gray-300 px-3 py-2 text-sm"
                rows={2}
              />
            </div>
          )}

          {/* Comment panel (shared) */}
          {showComment && (
            <div className="mt-3 border-t border-gray-200 pt-3 animate-in fade-in slide-in-from-top-2 duration-150">
              <textarea
                ref={commentRef}
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                placeholder="Add general notes..."
                aria-label="General notes"
                className="w-full resize-none rounded-xl border border-gray-300 px-3 py-2 text-sm"
                rows={2}
                disabled={disabled}
              />
              <div className="flex justify-end gap-2 mt-2">
                <button
                  type="button"
                  onClick={() => {
                    setCommentText(initialRating?.comment || '');
                    setShowComment(false);
                  }}
                  className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-[13px] font-semibold text-gray-700 transition-colors hover:border-blue-600"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleCommentSave}
                  className="rounded-lg bg-[#1f2b37] px-3 py-1.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#2a3a4a]"
                >
                  Save
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default MessageRatingPanel;

