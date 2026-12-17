/**
 * TodayScheduleWidget — Chronological list of today's scheduled calls/SMS.
 * Shows patient name, time, channel, protocol, status.
 * Supports reschedule and cancel actions.
 */
import { useState } from 'react';
import { rescheduleTouchpoint, skipTouchpoint, type ActiveProtocolWithDetails } from '../../api';
import { toast } from 'sonner';
import { CalendarClock, CalendarX2, MessageSquare, Phone } from 'lucide-react';
import { CardHeader, Spinner } from '../command-center/primitives';

interface TouchpointItem {
  touchpointId: string;
  protocolId: string;
  patientName: string;
  patientId: string;
  scheduledAt: string;
  channel: 'call' | 'sms';
  purpose: string;
  status: string;
  protocolName: string;
  outcome?: string;
}

interface TodayScheduleWidgetProps {
  items: TouchpointItem[];
  loading: boolean;
  onRefresh: () => void;
}

function formatTime(dateStr: string): string {
  return new Date(dateStr).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function getOutcomeLabel(outcome?: string): string {
  if (!outcome) return '';
  const labels: Record<string, string> = {
    answered: 'Answered',
    no_answer: 'No answer',
    busy: 'Busy',
    left_voicemail: 'Voicemail left',
    wrong_number: 'Wrong number',
    declined: 'Declined',
    scheduled: 'Scheduled',
    callback_requested: 'Callback requested',
  };
  return labels[outcome] || outcome;
}

// Status reads as a pill + tinted channel chip (brand status colours), never a bare dot.
function getStatusStyles(status: string): { chip: string; pill: string } {
  if (status === 'completed') {
    return { chip: 'bg-[var(--cc-green-bg)] text-[#3f725d]', pill: 'bg-[var(--cc-green-bg)] text-[#3f725d]' };
  }
  if (status === 'skipped') {
    return { chip: 'bg-[#f1f3f5] text-[var(--cc-ink-soft)]', pill: 'bg-[#f1f3f5] text-[var(--cc-ink-soft)]' };
  }
  if (status === 'failed') {
    return { chip: 'bg-[var(--cc-red-bg)] text-[#b04431]', pill: 'bg-[var(--cc-red-bg)] text-[#b04431]' };
  }
  // pending
  return { chip: 'bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deeper)]', pill: 'bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deeper)]' };
}

function getStatusLabel(status: string, outcome?: string): string {
  const outcomeLabel = getOutcomeLabel(outcome);
  if (outcomeLabel) return outcomeLabel;
  if (status === 'skipped') return 'Skipped';
  if (status === 'failed') return 'Failed';
  return 'Done';
}

function ChannelChip({ channel, tone }: { channel: 'call' | 'sms'; tone: string }) {
  const Icon = channel === 'call' ? Phone : MessageSquare;
  return (
    <span
      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${tone}`}
      title={channel === 'call' ? 'Call' : 'SMS'}
    >
      <Icon size={16} aria-hidden="true" />
    </span>
  );
}

const scheduleIcon = <CalendarClock size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden="true" />;

export default function TodayScheduleWidget({ items, loading, onRefresh }: TodayScheduleWidgetProps) {
  const [rescheduleId, setRescheduleId] = useState<string | null>(null);
  const [rescheduleTime, setRescheduleTime] = useState('');
  const [actionInProgress, setActionInProgress] = useState<string | null>(null);

  const handleReschedule = async (touchpointId: string) => {
    if (!rescheduleTime) {
      toast.error('Please select a new time');
      return;
    }
    try {
      setActionInProgress(touchpointId);
      await rescheduleTouchpoint(touchpointId, new Date(rescheduleTime).toISOString());
      toast.success('Touchpoint rescheduled');
      setRescheduleId(null);
      setRescheduleTime('');
      onRefresh();
    } catch {
      toast.error('Failed to reschedule');
    } finally {
      setActionInProgress(null);
    }
  };

  const handleCancel = async (touchpointId: string) => {
    try {
      setActionInProgress(touchpointId);
      await skipTouchpoint(touchpointId, 'Cancelled from dashboard');
      toast.success('Touchpoint cancelled');
      onRefresh();
    } catch {
      toast.error('Failed to cancel');
    } finally {
      setActionInProgress(null);
    }
  };

  // Separate pending and completed
  const pending = items.filter((i) => i.status === 'pending');
  const completed = items.filter((i) => i.status !== 'pending');

  if (loading) {
    return (
      <div className="cc-card p-6">
        <CardHeader className="min-h-[36px] [&>h3]:mb-0" icon={scheduleIcon} title="Today's Schedule" />
        <Spinner />
      </div>
    );
  }

  return (
    <div className="cc-card p-6">
      <CardHeader className="min-h-[36px] [&>h3]:mb-0"
        icon={scheduleIcon}
        title="Today's Schedule"
        action={
          pending.length > 0 ? (
            <span className="cc-mono inline-flex rounded-full bg-[var(--cc-sky-bg)] px-3 py-1 text-xs font-semibold text-[var(--cc-sky-deeper)]">
              {pending.length} upcoming
            </span>
          ) : undefined
        }
      />

      {items.length === 0 ? (
        <div className="cc-empty">
          <CalendarX2 size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden="true" />
          <strong>Nothing scheduled</strong>
          <span>No calls or messages scheduled for today</span>
        </div>
      ) : (
        <div className="cc-scroll mt-4 max-h-[420px] overflow-y-auto">
          {/* Pending items first */}
          {pending.map((item) => {
            const styles = getStatusStyles(item.status);
            const isRescheduling = rescheduleId === item.touchpointId;
            const isActioning = actionInProgress === item.touchpointId;

            return (
              <div
                key={item.touchpointId}
                className="flex min-h-[64px] flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--cc-line)] px-2 py-3 transition-colors last:border-b-0 hover:bg-[#f3f8fd]"
              >
                {/* Time */}
                <span className="cc-mono w-[72px] shrink-0 text-right text-sm font-semibold text-[var(--cc-ink)]">
                  {formatTime(item.scheduledAt)}
                </span>

                {/* Channel */}
                <ChannelChip channel={item.channel} tone={styles.chip} />

                {/* Patient + Protocol */}
                <div className="min-w-0 flex-1 basis-40">
                  <p className="truncate text-[15px] font-medium text-[var(--cc-ink)]">{item.patientName}</p>
                  <p className="truncate text-[13px] text-[var(--cc-ink-soft)]">
                    {item.channel === 'call' ? 'Call' : 'SMS'} · {item.protocolName}
                  </p>
                </div>

                {/* Actions */}
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  {isRescheduling ? (
                    <>
                      <input
                        type="datetime-local"
                        value={rescheduleTime}
                        onChange={(e) => setRescheduleTime(e.target.value)}
                        aria-label={`New time for ${item.patientName}`}
                        className="h-9 rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-2 text-[13px] text-[var(--cc-ink)]"
                      />
                      <button
                        type="button"
                        onClick={() => handleReschedule(item.touchpointId)}
                        disabled={isActioning}
                        className="cc-btn cc-btn--primary cc-btn--sm min-h-[36px]"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setRescheduleId(null)}
                        className="cc-btn cc-btn--sm min-h-[36px]"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setRescheduleId(item.touchpointId);
                          setRescheduleTime(item.scheduledAt.slice(0, 16));
                        }}
                        disabled={isActioning}
                        className="cc-btn cc-btn--sm min-h-[36px]"
                        title="Reschedule"
                      >
                        Reschedule
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCancel(item.touchpointId)}
                        disabled={isActioning}
                        className="cc-btn cc-btn--sm min-h-[36px] !text-[#b04431] hover:!border-[var(--cc-red)]"
                        title="Cancel"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {/* Completed items */}
          {completed.length > 0 && (
            <>
              {pending.length > 0 && (
                <p className="cc-eyebrow border-t border-[var(--cc-line)] px-2 pb-1 pt-4">Earlier today</p>
              )}
              {completed.map((item) => {
                const styles = getStatusStyles(item.status);
                return (
                  <div
                    key={item.touchpointId}
                    className="flex min-h-[64px] items-center gap-3 border-b border-[var(--cc-line)] px-2 py-3 last:border-b-0"
                  >
                    <span className="cc-mono w-[72px] shrink-0 text-right text-sm text-[var(--cc-ink-soft)]">
                      {formatTime(item.scheduledAt)}
                    </span>
                    <ChannelChip channel={item.channel} tone={styles.chip} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[15px] text-[var(--cc-ink-soft)]">{item.patientName}</p>
                      <p className="truncate text-[13px] text-[var(--cc-ink-soft)]">
                        {item.channel === 'call' ? 'Call' : 'SMS'} · {item.protocolName}
                      </p>
                    </div>
                    <span className={`inline-flex shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${styles.pill}`}>
                      {getStatusLabel(item.status, item.outcome)}
                    </span>
                  </div>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export type { TouchpointItem };
