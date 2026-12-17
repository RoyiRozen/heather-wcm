/**
 * SummaryBar — KPI metric cards at the top of the dashboard.
 * Red Flags | Touchpoint due today | Completed today
 */

import type { ReactNode } from 'react';
import { AlertTriangle, CalendarClock, CheckCircle2, type LucideIcon } from 'lucide-react';

interface SummaryBarProps {
  emergencyEscalations: number;
  callsToday: number;
  completedToday: number;
  onClickEscalations?: () => void;
  onClickSchedule?: () => void;
  onClickCompleted?: () => void;
  extraCard?: ReactNode;
}

type CardColor = 'red' | 'sky' | 'green';

// Status = tinted icon chip + deepened brand figure on a white card (no tinted
// full-card fills): High Coral-deep, Sky-deep, Stable sage.
const CARD_THEME: Record<CardColor, { chip: string; value: string; icon: LucideIcon }> = {
  red: { chip: 'bg-[var(--cc-red-bg)] text-[var(--cc-red)]', value: 'text-[var(--cc-red)]', icon: AlertTriangle },
  sky: { chip: 'bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deep)]', value: 'text-[var(--cc-sky-deep)]', icon: CalendarClock },
  green: { chip: 'bg-[var(--cc-green-bg)] text-[var(--cc-green)]', value: 'text-[var(--cc-green)]', icon: CheckCircle2 },
};

function MetricCard({
  label,
  value,
  subtext,
  color,
  onClick,
}: {
  label: string;
  value: number;
  subtext?: string;
  color: CardColor;
  onClick?: () => void;
}) {
  const theme = CARD_THEME[color];
  const Icon = theme.icon;

  return (
    <button
      type="button"
      onClick={onClick}
      className="cc-card group flex h-full min-h-[152px] w-full flex-col justify-between p-5 text-left transition-all duration-200 hover:-translate-y-0.5 hover:border-[var(--cc-sky-deep)] hover:shadow-[var(--cc-shadow-md)]"
    >
      <div className="flex items-start justify-between gap-3">
        <span className="cc-eyebrow min-w-0 pt-2">{label}</span>
        <span
          className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${theme.chip}`}
          aria-hidden="true"
        >
          <Icon size={18} />
        </span>
      </div>

      <div className="mt-4">
        <span className={`cc-mono block text-[2.5rem] font-semibold leading-none tracking-tight ${theme.value}`}>
          {value}
        </span>
        {subtext && (
          <span className="mt-2 block text-[13px] font-medium text-[var(--cc-ink-soft)]">{subtext}</span>
        )}
      </div>
    </button>
  );
}

export default function SummaryBar({
  emergencyEscalations,
  callsToday,
  completedToday,
  onClickEscalations,
  onClickSchedule,
  onClickCompleted,
  extraCard,
}: SummaryBarProps) {
  return (
    <div className="grid grid-cols-1 items-stretch gap-4 md:grid-cols-2 xl:grid-cols-4">
      <MetricCard
        label="Red Flags"
        value={emergencyEscalations}
        subtext="Emergency escalations to review"
        color="red"
        onClick={onClickEscalations}
      />
      <MetricCard
        label="Touchpoint due today"
        value={callsToday}
        subtext="Scheduled calls & messages"
        color="sky"
        onClick={onClickSchedule}
      />
      <MetricCard
        label="Completed today"
        value={completedToday}
        subtext="Conversations across all patients"
        color="green"
        onClick={onClickCompleted}
      />
      {extraCard}
    </div>
  );
}
