/**
 * Conversation Scorecard Component
 * Displays interaction scoring with transparent explanations
 */

import React, { useState, useEffect } from 'react';
import {
  getInteractionScorecard,
  recomputeScorecard,
  type InteractionScorecard,
  type InteractionSeverity,
} from '../api';
import { ClipboardCheck, MessagesSquare, RefreshCw, ShieldCheck, X } from 'lucide-react';

interface ConversationScorecardProps {
  checklistId: string;
  onClose?: () => void;
  compact?: boolean;
}

const SEVERITY_COLORS: Record<InteractionSeverity, { bg: string; text: string; border: string }> = {
  green: { bg: 'bg-green-50', text: 'text-green-700', border: 'border-green-200' },
  yellow: { bg: 'bg-yellow-50', text: 'text-yellow-700', border: 'border-yellow-200' },
  red: { bg: 'bg-red-50', text: 'text-red-700', border: 'border-red-200' },
};

const SEVERITY_LABELS: Record<InteractionSeverity, string> = {
  green: 'On Track',
  yellow: 'Needs Attention',
  red: 'Requires Action',
};

export default function ConversationScorecard({
  checklistId,
  onClose,
  compact = false,
}: ConversationScorecardProps) {
  const [scorecard, setScorecard] = useState<InteractionScorecard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [recomputing, setRecomputing] = useState(false);

  useEffect(() => {
    loadScorecard();
  }, [checklistId]);

  const loadScorecard = async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await getInteractionScorecard(checklistId);
      setScorecard(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load scorecard');
    } finally {
      setLoading(false);
    }
  };

  const handleRecompute = async () => {
    try {
      setRecomputing(true);
      const result = await recomputeScorecard(checklistId);
      setScorecard(result.scorecard);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to recompute scorecard');
    } finally {
      setRecomputing(false);
    }
  };

  if (loading) {
    return (
      <div className={`rounded-[18px] border border-gray-200 bg-white shadow-[0_1px_2px_rgba(17,24,39,0.04),0_2px_8px_-2px_rgba(17,24,39,0.06)] p-6 ${compact ? 'max-w-sm' : ''}`} aria-busy="true">
        <div className="animate-pulse space-y-4">
          <div className="h-4 bg-gray-200 rounded w-1/3"></div>
          <div className="h-24 bg-gray-200 rounded"></div>
          <div className="h-4 bg-gray-200 rounded w-2/3"></div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={`rounded-[18px] border border-gray-200 bg-white shadow-[0_1px_2px_rgba(17,24,39,0.04),0_2px_8px_-2px_rgba(17,24,39,0.06)] p-6 ${compact ? 'max-w-sm' : ''}`}>
        <div className="rounded-xl border border-red-200 bg-red-100 px-4 py-3 text-sm text-red-700" role="alert">
          {error}
          <button
            onClick={loadScorecard}
            className="ml-2 font-semibold text-blue-700 underline hover:no-underline"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!scorecard) {
    return null;
  }

  const severityStyle = SEVERITY_COLORS[scorecard.severity];

  if (compact) {
    return (
      <div className={`rounded-xl border ${severityStyle.border} ${severityStyle.bg} p-4`}>
        <div className="flex items-center justify-between">
          <div>
            <span className={`text-sm font-semibold ${severityStyle.text}`}>
              {SEVERITY_LABELS[scorecard.severity]}
            </span>
            <span className="ml-2 text-sm tabular-nums text-gray-600">
              Score: {Math.round(scorecard.overallScore)}/100
            </span>
          </div>
          <ScoreRing score={scorecard.overallScore} severity={scorecard.severity} size="sm" />
        </div>
        {scorecard.missingItems.length > 0 && (
          <div className="mt-2 text-[13px] text-gray-600">
            {scorecard.missingItems.length} missing item{scorecard.missingItems.length > 1 ? 's' : ''}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-[18px] border border-gray-200 bg-white shadow-[0_1px_2px_rgba(17,24,39,0.04),0_2px_8px_-2px_rgba(17,24,39,0.06)] overflow-hidden">
      {/* Header */}
      <div className={`px-6 py-5 border-b ${severityStyle.border} ${severityStyle.bg}`}>
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-[17px] font-semibold text-gray-900">Conversation Scorecard</h3>
            <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold mt-1.5 bg-white/70 ${severityStyle.text} ${severityStyle.bg} border ${severityStyle.border}`}>
              {SEVERITY_LABELS[scorecard.severity]}
            </span>
          </div>
          <div className="flex items-center gap-4">
            <ScoreRing score={scorecard.overallScore} severity={scorecard.severity} size="lg" />
            {onClose && (
              <button
                onClick={onClose}
                aria-label="Close scorecard"
                className="flex h-10 w-10 items-center justify-center rounded-xl text-gray-600 transition-colors hover:bg-white/70 hover:text-gray-900"
              >
                <X className="h-5 w-5" aria-hidden />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Score Breakdown */}
      <div className="p-6 space-y-6">
        {/* Summary */}
        {scorecard.explanation.summary && (
          <div className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-[15px] leading-relaxed text-gray-700">
            {scorecard.explanation.summary}
          </div>
        )}

        {/* Individual Scores */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <ScoreCard
            label="Coverage"
            score={scorecard.coverageScore}
            explanation={scorecard.explanation.coverage}
            icon={<ClipboardCheck className="h-5 w-5" aria-hidden />}
          />
          <ScoreCard
            label="Safety"
            score={scorecard.safetyScore}
            explanation={scorecard.explanation.safety}
            icon={<ShieldCheck className="h-5 w-5" aria-hidden />}
          />
          <ScoreCard
            label="Engagement"
            score={scorecard.engagementScore}
            explanation={scorecard.explanation.engagement}
            icon={<MessagesSquare className="h-5 w-5" aria-hidden />}
          />
        </div>

        {/* Missing Items */}
        {scorecard.missingItems.length > 0 && (
          <div>
            <h4 className="mb-3 text-xs font-semibold uppercase tracking-[0.13em] text-gray-600">Missing Items</h4>
            <ul className="space-y-2">
              {scorecard.missingItems.map((item, index) => (
                <li
                  key={index}
                  className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-gray-700"
                >
                  <X className="mt-0.5 h-4 w-4 flex-shrink-0 text-red-600" aria-hidden />
                  <div>
                    <span className="font-semibold text-gray-900">{formatItemKey(item.key)}</span>
                    {item.reason && <p className="mt-0.5 text-[13px] leading-relaxed text-gray-600">{item.reason}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Actions */}
        <div className="flex justify-end border-t border-gray-200 pt-4">
          <button
            onClick={handleRecompute}
            disabled={recomputing}
            className="inline-flex min-h-[40px] items-center rounded-xl border border-gray-300 bg-white px-4 text-sm font-semibold text-gray-700 transition-colors hover:border-blue-600 hover:text-gray-900 disabled:opacity-50"
          >
            <RefreshCw className={`mr-2 h-4 w-4 ${recomputing ? 'animate-spin' : ''}`} aria-hidden />
            {recomputing ? 'Recomputing...' : 'Recompute Score'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Sub-components

interface ScoreRingProps {
  score: number;
  severity: InteractionSeverity;
  size: 'sm' | 'lg';
}

function ScoreRing({ score, severity, size }: ScoreRingProps) {
  const dimensions = size === 'lg' ? { width: 64, radius: 26, stroke: 6 } : { width: 40, radius: 16, stroke: 4 };
  const circumference = 2 * Math.PI * dimensions.radius;
  const offset = circumference * (1 - score / 100);

  const colorClasses: Record<InteractionSeverity, string> = {
    green: 'text-green-600',
    yellow: 'text-yellow-600',
    red: 'text-red-600',
  };

  return (
    <div className="relative" style={{ width: dimensions.width, height: dimensions.width }}>
      <svg className="w-full h-full transform -rotate-90">
        <circle
          cx={dimensions.width / 2}
          cy={dimensions.width / 2}
          r={dimensions.radius}
          stroke="currentColor"
          strokeWidth={dimensions.stroke}
          fill="transparent"
          className="text-gray-200"
        />
        <circle
          cx={dimensions.width / 2}
          cy={dimensions.width / 2}
          r={dimensions.radius}
          stroke="currentColor"
          strokeWidth={dimensions.stroke}
          fill="transparent"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className={`${colorClasses[severity]} transition-all duration-500`}
        />
      </svg>
      <span className={`absolute inset-0 flex items-center justify-center ${size === 'lg' ? 'text-lg' : 'text-xs'} font-semibold tabular-nums text-gray-800`}>
        {Math.round(score)}
      </span>
    </div>
  );
}

interface ScoreCardProps {
  label: string;
  score: number;
  explanation: string;
  icon: React.ReactNode;
}

function ScoreCard({ label, score, explanation, icon }: ScoreCardProps) {
  const getScoreColor = (score: number) => {
    if (score >= 70) return 'text-green-600';
    if (score >= 40) return 'text-yellow-600';
    return 'text-red-600';
  };

  return (
    <div className="flex h-full flex-col rounded-xl border border-gray-200 bg-gray-50 p-4">
      <div className="mb-2 flex items-center gap-2 text-gray-600">
        {icon}
        <span className="text-sm font-semibold">{label}</span>
      </div>
      <div className={`text-2xl font-semibold tabular-nums ${getScoreColor(score)}`}>
        {Math.round(score)}
        <span className="text-sm font-normal text-gray-500">/100</span>
      </div>
      <p className="mt-2 line-clamp-3 text-[13px] leading-relaxed text-gray-600" title={explanation}>{explanation}</p>
    </div>
  );
}

function formatItemKey(key: string): string {
  return key
    .split('_')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

// Export for use in timeline
export { ScoreRing };

