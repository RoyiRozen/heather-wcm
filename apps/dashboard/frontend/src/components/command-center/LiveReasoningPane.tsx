/**
 * Live reasoning pane — ADD-G G4 (FEATURE_ED_TRANSITIONS).
 *
 * While a call is in flight, this shows what Heather NOTICED, what TIER she put
 * it in, and what she will do NEXT — three stacked lists, text only, in the
 * order the lines arrived.
 *
 * What it is not: a narration. Every line it renders was published by the
 * server from something that already happened — a `heather_actions` row (whose
 * stored `summary` is the text verbatim), an escalation, or a tool turn. There
 * is no model call behind this pane and no score in it; the reader can check
 * every line against the record afterwards and find it there.
 *
 * "Live" here means the socket, not a poll: the pane appears when the first
 * line for this patient arrives and stays for the rest of the session, so the
 * clinician can read back over a call that has just ended. It renders nothing
 * at all until a line arrives, so it costs a non-ED profile exactly one
 * subscription and no layout.
 */
import { useEffect, useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import { dashboardWS } from '../../lib/dashboard-websocket';
import {
  appendReasoningLine,
  isReasoningKind,
  type ReasoningKind,
  type ReasoningLine,
} from '../../lib/command-center/liveReasoning';
import { CardHeader } from './primitives';

interface ReasoningEventPayload {
  patientId?: string;
  transcriptId?: string | null;
  at?: string;
  kind?: string;
  text?: string;
}

const LIST_ORDER: ReasoningKind[] = ['noticed', 'tier', 'next'];

const LIST_LABEL: Record<ReasoningKind, string> = {
  noticed: 'Noticed',
  tier: 'Tier',
  next: 'Next',
};

/**
 * Brand rule: warm accents, never traffic-light colors, and no colored left
 * stroke on a row. Each list is identified by its heading's color alone.
 */
const LIST_COLOR: Record<ReasoningKind, string> = {
  noticed: 'var(--cc-sky-deep)',
  tier: '#D2553F',
  next: '#4E8C73',
};

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function LiveReasoningPane({
  patientId,
  /** Wraps the pane only when there is something to show, so a profile with no
   *  live call renders no empty card. */
  wrapper,
}: {
  patientId: string;
  wrapper?: (children: React.ReactNode) => React.ReactElement;
}) {
  const [lines, setLines] = useState<ReasoningLine[]>([]);
  const counter = useRef(0);

  useEffect(() => {
    setLines([]);
    counter.current = 0;

    dashboardWS.connect().catch(() => {
      // The client falls back to HTTP polling on its own; the pane simply
      // stays empty if neither transport carries an event.
    });

    const unsubscribe = dashboardWS.on('reasoning:event', (payload: ReasoningEventPayload) => {
      if (!payload || payload.patientId !== patientId) return;
      if (!isReasoningKind(payload.kind)) return;
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!text) return;
      counter.current += 1;
      const line: ReasoningLine = {
        id: `${payload.kind}-${counter.current}`,
        kind: payload.kind,
        text,
        at: typeof payload.at === 'string' ? payload.at : new Date().toISOString(),
      };
      setLines((current) => appendReasoningLine(current, line));
    });

    return unsubscribe;
  }, [patientId]);

  if (lines.length === 0) return null;

  const pane = (
    <div id="live-reasoning">
      <CardHeader
        icon={<Activity size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
        title="Heather's reasoning"
        count={lines.length}
        action={
          <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
            live
          </span>
        }
      />
      <p className="mb-4 mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
        What she noticed, the tier she gave it, and what happens next, each line as it was
        recorded.
      </p>

      <div className="flex flex-col gap-4">
        {LIST_ORDER.map((kind) => {
          const entries = lines.filter((line) => line.kind === kind);
          return (
            <div key={kind}>
              <p
                className="cc-eyebrow mb-1.5"
                style={{ color: LIST_COLOR[kind] }}
              >
                {LIST_LABEL[kind]}
              </p>
              {entries.length === 0 ? (
                <p className="text-[13px]" style={{ color: 'var(--cc-ink-faint)' }}>
                  Nothing yet.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {entries.map((line) => (
                    <li
                      key={line.id}
                      className="rounded-xl px-3 py-2"
                      style={{ background: 'var(--cc-sky-bg)' }}
                    >
                      <p
                        className="break-words text-[14px] leading-snug"
                        style={{ color: 'var(--cc-ink)' }}
                      >
                        {line.text}
                      </p>
                      <p
                        className="cc-mono mt-0.5 text-[12px]"
                        style={{ color: 'var(--cc-ink-soft)' }}
                      >
                        {formatTime(line.at)}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );

  return wrapper ? wrapper(pane) : pane;
}

export default LiveReasoningPane;
