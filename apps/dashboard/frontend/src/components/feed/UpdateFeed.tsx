import { useState, useMemo, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
} from 'lucide-react';
import type { PatientUpdate, Action } from '../../pages/FeedPage';
import { PatientUpdateCard } from './PatientUpdateCard';

interface UpdateFeedProps {
  updates: PatientUpdate[];
  search: string;
  sort: 'recent' | 'priority';
  reviewedFilter: 'unreviewed' | 'reviewed' | 'all';
  dateRange: string;
  selectedProtocols: string[];
  reviewedIds: Set<string>;
  onReviewed: (id: string) => void;
  onRefresh?: () => void;
}

export function UpdateFeed({
  updates,
  search,
  sort,
  reviewedFilter,
  dateRange,
  selectedProtocols,
  reviewedIds,
  onReviewed,
  onRefresh
}: UpdateFeedProps) {

  const getDateRangeStart = (range: string): Date | null => {
    const now = new Date();
    switch (range) {
      case 'today': {
        const start = new Date(now);
        start.setHours(0, 0, 0, 0);
        return start;
      }
      case '3days':
        return new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      case 'week':
        return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      case 'month':
        return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      default:
        return null;
    }
  }

  const groupedUpdates = useMemo(() => {
    let list = [...updates];

    // Search
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (u) =>
          u.patientName.toLowerCase().includes(q) ||
          u.summary.toLowerCase().includes(q) ||
          (u.conditions && u.conditions.some((c) => c.toLowerCase().includes(q))) ||
          u.mrn.toLowerCase().includes(q)
      );
    }

    // Reviewed filter
    if (reviewedFilter === 'unreviewed') {
      list = list.filter((u) => !reviewedIds.has(u.id));
    } else if (reviewedFilter === 'reviewed') {
      list = list.filter((u) => reviewedIds.has(u.id));
    }

    // Date range
    const rangeStart = getDateRangeStart(dateRange);
    if (rangeStart) {
      list = list.filter((u) => u.timestamp >= rangeStart);
    }

    // Protocol filter
    if (selectedProtocols.length > 0) {
      list = list.filter((u) =>
        u.actions.some((a) => selectedProtocols.includes(a.type))
      );
    }

    // Separate into three groups: red (urgent), yellow (attention/at-risk), and green (normal)
    const red = list.filter(u => u.priority === 'urgent');
    const yellow = list.filter(u => u.priority === 'attention');
    const green = list.filter(u => u.priority === 'normal');

    // Sort Red by escalation level (emergency > urgent > moderate) then recency
    const escalationOrder: Record<string, number> = { emergency: 0, urgent: 1, moderate: 2 };

    if (sort === 'priority') {
      red.sort((a, b) => {
        // First sort by escalation level
        const aEsc = escalationOrder[a.escalationLevel || ''] ?? 3;
        const bEsc = escalationOrder[b.escalationLevel || ''] ?? 3;
        if (aEsc !== bEsc) return aEsc - bEsc;
        return b.timestamp.getTime() - a.timestamp.getTime();
      });

      yellow.sort((a, b) => {
        const aEsc = escalationOrder[a.escalationLevel || ''] ?? 3;
        const bEsc = escalationOrder[b.escalationLevel || ''] ?? 3;
        if (aEsc !== bEsc) return aEsc - bEsc;
        return b.timestamp.getTime() - a.timestamp.getTime();
      });
    } else {
      // Even in 'recent' mode, sort by escalation level first
      red.sort((a, b) => {
        const aEsc = escalationOrder[a.escalationLevel || ''] ?? 3;
        const bEsc = escalationOrder[b.escalationLevel || ''] ?? 3;
        if (aEsc !== bEsc) return aEsc - bEsc;
        return b.timestamp.getTime() - a.timestamp.getTime();
      });
    }

    // Sort Green by recency
    green.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

    return { red, yellow, green };
  }, [updates, sort, search, reviewedFilter, dateRange, selectedProtocols, reviewedIds]);

  return (
    <div className="mx-auto max-w-7xl">
      {/* Feed Sections */}
      <div className="flex flex-col gap-10">
        {/* Urgent Section */}
        <section>
          <div className="flex items-center gap-4 mb-4 bg-[var(--bg-elevated)] p-3 rounded-lg border border-slate-200">
            <h2 className="text-sm font-bold text-[#EF4444] uppercase tracking-widest flex items-center gap-2 m-0">
              <AlertTriangle className="h-4 w-4" />
              Needs Follow-up ({groupedUpdates.red.length})
            </h2>
          </div>

          <div className="flex flex-col gap-4">
            {groupedUpdates.red.length === 0 ? (
              <div className="py-12 text-center text-slate-500 text-sm bg-white/50 rounded-xl border border-dashed border-slate-200">
                No patients require immediate follow-up.
              </div>
            ) : (
              groupedUpdates.red.map((update) => (
                <PatientUpdateCard key={update.id} update={update} onReviewed={onReviewed} onRefresh={onRefresh} />
              ))
            )}
          </div>
        </section>

        {/* Yellow Zone Section */}
        <section>
          <div className="flex items-center gap-4 mb-4 bg-[var(--bg-elevated)] p-3 rounded-lg border border-slate-200">
            <h2 className="text-sm font-bold text-amber-500 uppercase tracking-widest flex items-center gap-2 m-0">
              <AlertTriangle className="h-4 w-4" />
              At Risk ({groupedUpdates.yellow.length})
            </h2>
          </div>

          <div className="flex flex-col gap-4">
            {groupedUpdates.yellow.length === 0 ? (
              <div className="py-12 text-center text-slate-500 text-sm bg-white/50 rounded-xl border border-dashed border-slate-200">
                No patients in the yellow zone.
              </div>
            ) : (
              groupedUpdates.yellow.map((update) => (
                <PatientUpdateCard key={update.id} update={update} onReviewed={onReviewed} onRefresh={onRefresh} />
              ))
            )}
          </div>
        </section>

        {/* Normal Section */}
        <section>
          <div className="flex items-center gap-4 mb-4 bg-[var(--bg-elevated)] p-3 rounded-lg border border-slate-200">
            <h2 className="text-sm font-bold text-emerald-600 uppercase tracking-widest flex items-center gap-2 m-0">
              <CheckCircle2 className="h-4 w-4" />
              All Set ({groupedUpdates.green.length})
            </h2>
          </div>

          <div className="flex flex-col gap-4">
            {groupedUpdates.green.length === 0 ? (
              <div className="py-12 text-center text-slate-500 text-sm bg-white/50 rounded-xl border border-dashed border-slate-200">
                No patients in this category.
              </div>
            ) : (
              groupedUpdates.green.map((update) => (
                <PatientUpdateCard key={update.id} update={update} onReviewed={onReviewed} onRefresh={onRefresh} />
              ))
            )}
          </div>
        </section>
      </div>

      {/* Footer */}
      {(groupedUpdates.red.length > 0 || groupedUpdates.yellow.length > 0 || groupedUpdates.green.length > 0) && (
        <p className="mt-12 text-center text-xs text-slate-500">
          Showing {groupedUpdates.red.length + groupedUpdates.yellow.length + groupedUpdates.green.length} patients &middot; Summaries generated by AI from patient encounter transcripts
        </p>
      )}
    </div>
  );
}
