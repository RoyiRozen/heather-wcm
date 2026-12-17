/**
 * EscalationWidget — Shows urgent/emergency escalations with strong visual treatment.
 * Red left border for emergency, amber for urgent, lavender for moderate.
 */
import { type Escalation } from '../../api';

interface EscalationWidgetProps {
  escalations: Escalation[];
  loading: boolean;
  onReview: (escalation: Escalation) => void;
  onViewAll: () => void;
}

const LEVEL_STYLES: Record<Escalation['level'], { border: string; bg: string; badge: string; badgeText: string }> = {
  emergency: {
    border: 'border-l-[#EF4444]',
    bg: 'bg-[#EF4444]/5',
    badge: 'bg-[#EF4444] text-white',
    badgeText: 'Emergency',
  },
  urgent: {
    border: 'border-l-[#F59E0B]',
    bg: 'bg-[#F59E0B]/5',
    badge: 'bg-[#F59E0B] text-white',
    badgeText: 'Urgent',
  },
  moderate: {
    border: 'border-l-[#BBBAD9]',
    bg: 'bg-[#BBBAD9]/5',
    badge: 'bg-[#BBBAD9] text-white',
    badgeText: 'Moderate',
  },
};

function formatTimeSince(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffHours / 24);

  if (diffDays > 0) return `${diffDays}d ${diffHours % 24}h ago`;
  if (diffHours > 0) return `${diffHours}h ago`;
  const diffMins = Math.floor(diffMs / (1000 * 60));
  return `${diffMins}m ago`;
}

function formatPatientName(esc: Escalation): string {
  const first = esc.patient?.firstName || '';
  const last = esc.patient?.lastName || '';
  const name = `${first} ${last}`.trim();
  return name || 'Unknown patient';
}

export default function EscalationWidget({ escalations, loading, onReview, onViewAll }: EscalationWidgetProps) {
  if (loading) {
    return (
      <div className="card p-6">
        <h3 className="text-base font-semibold text-[var(--fg)] mb-4">Escalations</h3>
        <div className="flex items-center justify-center py-8">
          <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-[#EF4444]"></div>
        </div>
      </div>
    );
  }

  // Sort: emergency first, then urgent, then moderate
  const levelOrder: Record<string, number> = { emergency: 0, urgent: 1, moderate: 2 };
  const sorted = [...escalations].sort((a, b) => (levelOrder[a.level] ?? 3) - (levelOrder[b.level] ?? 3));

  return (
    <div className="card p-6">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-base font-semibold text-[var(--fg)]">
          Escalations
          {escalations.length > 0 && (
            <span className="ml-2 inline-flex items-center justify-center min-w-6 h-6 px-1.5 text-xs font-bold text-white bg-[#EF4444] rounded-full">
              {escalations.length}
            </span>
          )}
        </h3>
        <button
          type="button"
          onClick={onViewAll}
          className="text-sm font-medium text-[var(--brand-primary)] hover:underline"
        >
          View all
        </button>
      </div>

      {sorted.length === 0 ? (
        <div className="text-sm text-[var(--fg-muted)] py-4 text-center">
          No unreviewed escalations
        </div>
      ) : (
        <div className="space-y-3 max-h-[400px] overflow-y-auto">
          {sorted.map((esc) => {
            const styles = LEVEL_STYLES[esc.level];
            return (
              <div
                key={esc.id}
                className={`border-l-4 ${styles.border} ${styles.bg} rounded-lg p-4 transition-all hover:shadow-sm`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <span className={`px-2 py-0.5 rounded text-xs font-semibold ${styles.badge}`}>
                        {styles.badgeText}
                      </span>
                      {esc.notificationStatus === 'failed' && (
                        <span
                          className="px-2 py-0.5 rounded text-xs font-semibold bg-[#D2553F] text-white"
                          title="The on-call clinician SMS page failed to send. Follow up directly."
                        >
                          Page failed
                        </span>
                      )}
                      <span className="text-xs text-[var(--fg-muted)]">{formatTimeSince(esc.createdAt)}</span>
                    </div>
                    <p className="text-sm font-medium text-[var(--fg)] truncate">
                      {formatPatientName(esc)}
                    </p>
                    <p className="text-sm text-[var(--fg-muted)] line-clamp-2 mt-0.5">
                      {esc.reason}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onReview(esc)}
                    className="flex-shrink-0 px-3 py-1.5 text-xs font-semibold text-[var(--fg)] border border-[var(--border)] rounded-lg hover:bg-gray-50 transition-colors"
                  >
                    Review
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
