import type { ReactNode } from 'react';
import type {
  PatientProtocolGraphNodeRuntime,
  ProtocolGraphEdge,
  ProtocolGraphNode,
} from '../../api';

interface ProtocolGraphInspectorProps {
  node: ProtocolGraphNode | null;
  runtime?: PatientProtocolGraphNodeRuntime | null;
  incomingEdge?: ProtocolGraphEdge | null;
  readOnly?: boolean;
  onChangeNode?: (updates: Partial<ProtocolGraphNode>) => void;
  onChangeIncomingEdge?: (whenOutcomes: string[] | null) => void;
  onDeleteNode?: () => void;
  onDuplicateNode?: () => void;
}

export default function ProtocolGraphInspector({
  node,
  runtime,
  incomingEdge,
  readOnly = false,
  onChangeNode,
  onChangeIncomingEdge,
  onDeleteNode,
  onDuplicateNode,
}: ProtocolGraphInspectorProps) {
  const isLocked = Boolean(runtime && !runtime.isEditable);
  const inputsDisabled = readOnly || isLocked || !node;

  if (!node) {
    return (
      <div className="rounded-[18px] border border-[var(--border)] bg-white p-6 shadow-sm">
        <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[var(--fg-muted)]">
          Inspector
        </p>
        <p className="mt-3 text-sm text-[var(--fg-muted)]">
          Select a node to edit its channel, timing, purpose, and dependency rule.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-[18px] border border-[var(--border)] bg-white p-6 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[var(--fg-muted)]">
            Inspector
          </p>
          <h3 className="mt-2 break-words text-lg font-semibold leading-snug text-[var(--fg)]">{node.title}</h3>
          <p className="mt-1 text-sm text-[var(--fg-muted)]">
            {node.channel === 'call' ? 'Phone call' : 'SMS'} on day {node.dayOffset}
          </p>
        </div>
        {runtime && (
          <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold capitalize ${statusTone(runtime.status)}`}>
            {runtime.status}
          </span>
        )}
      </div>

      {runtime && (
        <div className="mt-4 rounded-xl bg-slate-50 p-3 text-[13px] leading-5 text-slate-600">
          <p>Scheduled {new Date(runtime.scheduledAt).toLocaleString()}</p>
          {runtime.executedAt && <p className="mt-1">Executed {new Date(runtime.executedAt).toLocaleString()}</p>}
          {runtime.outcome && <p className="mt-1">Outcome: {runtime.outcome.replace(/_/g, ' ')}</p>}
          {isLocked && (
            <p className="mt-2 font-medium text-amber-700">
              Completed, skipped, and already-due nodes are locked history.
            </p>
          )}
        </div>
      )}

      <div className="mt-5 space-y-4">
        <InspectorField label="Title">
          <input
            value={node.title}
            disabled={inputsDisabled}
            onChange={(event) => onChangeNode?.({ title: event.target.value })}
            className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
          />
        </InspectorField>

        <div className="grid gap-4 sm:grid-cols-2">
          <InspectorField label="Channel">
            <select
              value={node.channel}
              disabled={inputsDisabled}
              onChange={(event) => onChangeNode?.({ channel: event.target.value as ProtocolGraphNode['channel'] })}
              className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
            >
              <option value="sms">SMS</option>
              <option value="call">Phone Call</option>
            </select>
          </InspectorField>

          <InspectorField label="Time of day">
            <select
              value={node.timeOfDay}
              disabled={inputsDisabled}
              onChange={(event) => onChangeNode?.({ timeOfDay: event.target.value as ProtocolGraphNode['timeOfDay'] })}
              className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
            >
              <option value="morning">Morning</option>
              <option value="afternoon">Afternoon</option>
              <option value="evening">Evening</option>
              <option value="immediate">Immediate</option>
            </select>
          </InspectorField>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <InspectorField label="Day offset">
            <input
              type="number"
              value={node.dayOffset}
              disabled={inputsDisabled}
              onChange={(event) => onChangeNode?.({ dayOffset: Number(event.target.value) || 0 })}
              className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
            />
          </InspectorField>

          <InspectorField label="Minute offset">
            <input
              type="number"
              value={node.minuteOffset}
              disabled={inputsDisabled}
              onChange={(event) => onChangeNode?.({ minuteOffset: Number(event.target.value) || 0 })}
              className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
            />
          </InspectorField>
        </div>

        <InspectorField label="Goal / purpose">
          <input
            value={node.purpose}
            disabled={inputsDisabled}
            onChange={(event) => onChangeNode?.({ purpose: event.target.value })}
            className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
          />
        </InspectorField>

        <InspectorField label="Checklist items">
          <textarea
            value={node.checklistItems.map((item) => item.label).join('\n')}
            disabled={inputsDisabled}
            rows={4}
            onChange={(event) =>
              onChangeNode?.({
                checklistItems: event.target.value
                  .split('\n')
                  .map((label) => label.trim())
                  .filter(Boolean)
                  .map((label) => ({
                    key: label.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
                    label,
                    required: true,
                  })),
              })
            }
            className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
          />
        </InspectorField>

        <InspectorField label="Run when outcomes">
          <input
            value={(incomingEdge?.whenOutcomes || []).join(', ')}
            disabled={inputsDisabled || !incomingEdge}
            onChange={(event) =>
              onChangeIncomingEdge?.(
                event.target.value
                  .split(',')
                  .map((outcome) => outcome.trim())
                  .filter(Boolean),
              )
            }
            placeholder={incomingEdge ? 'answered, no_answer, voicemail' : 'Connect this node to set a dependency'}
            className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
          />
        </InspectorField>

        <InspectorField label="SMS message">
          <textarea
            value={node.messageTemplate || ''}
            disabled={inputsDisabled}
            rows={4}
            onChange={(event) => onChangeNode?.({ messageTemplate: event.target.value })}
            className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
          />
        </InspectorField>

        <InspectorField label="Call guidance">
          <textarea
            value={node.promptOverride || ''}
            disabled={inputsDisabled}
            rows={4}
            onChange={(event) => onChangeNode?.({ promptOverride: event.target.value })}
            className="w-full rounded-xl border border-[var(--border)] bg-white px-3.5 py-2.5 text-sm text-[var(--fg)] focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-600"
          />
        </InspectorField>
      </div>

      {!readOnly && !isLocked && (
        <div className="mt-5 flex gap-2">
          <button
            type="button"
            onClick={onDuplicateNode}
            className="min-h-[40px] flex-1 rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-[var(--fg)] transition-colors hover:bg-slate-50"
          >
            Duplicate
          </button>
          <button
            type="button"
            onClick={onDeleteNode}
            className="min-h-[40px] flex-1 rounded-xl border border-rose-200 bg-rose-50 px-4 text-sm font-semibold text-rose-700 transition-colors hover:bg-rose-100"
          >
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

/** completed = Sage, scheduled/pending = Sky, skipped/missed = Coral, cancelled = neutral. */
function statusTone(status: string): string {
  if (status === 'completed') return 'bg-emerald-100 text-emerald-700';
  if (status === 'pending' || status === 'scheduled') return 'bg-sky-100 text-sky-700';
  if (status === 'skipped' || status === 'missed' || status === 'failed') return 'bg-red-100 text-red-700';
  return 'bg-slate-100 text-slate-600';
}

function InspectorField({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-[var(--fg-muted)]">
        {label}
      </span>
      {children}
    </label>
  );
}
