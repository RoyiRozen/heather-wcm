/**
 * The call plan on the enrollment review step (FEATURE_ED_CALL_PLAN, PLAN 6.4.5).
 * Shows only what Heather will say from the papers: the condition in their words,
 * the medicines with their kind, the key warning signs and the one action, and
 * the follow-up lines. Rendered only while the switch is on for the org.
 */
import { ClipboardList } from 'lucide-react';
import type { CallPlanPreviewView } from '../../api/call-plan';

export type CallPlanPreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; plan: CallPlanPreviewView }
  | { status: 'failed' };

const SAGE = '#4E8C73';
const SAGE_TINT = '#E5F0EA';
const SAND = '#B57A43';
const SAND_TINT = '#F8EADB';
const GRAY = '#4b5563';
const SKY_DEEP = '#4E7BA6';

function KindPill({ kind }: { kind: 'required' | 'as_needed' }) {
  const required = kind === 'required';
  return (
    <span
      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px] font-semibold"
      style={{ background: required ? SAGE_TINT : SAND_TINT, color: required ? SAGE : SAND }}
    >
      {required ? 'Take every day as written' : 'Only if needed'}
    </span>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 text-[15px] sm:flex-row sm:gap-3">
      <span className="flex-shrink-0 sm:w-[160px]" style={{ color: GRAY }}>
        {label}
      </span>
      <div className="min-w-0 break-words" style={{ color: 'var(--cc-slate)' }}>
        {children}
      </div>
    </div>
  );
}

export function CallPlanReviewCard({
  state,
  stale = false,
  onReadAgain,
}: {
  state: CallPlanPreviewState;
  /** The form changed since this was read. */
  stale?: boolean;
  onReadAgain?: () => void;
}) {
  if (state.status === 'idle') return null;
  const plan = state.status === 'ready' ? state.plan : null;

  return (
    <section className="cc-card overflow-hidden" aria-live="polite">
      <div className="flex items-center gap-4 border-b p-6" style={{ borderColor: 'var(--cc-line)' }}>
        <span
          className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl"
          style={{ background: 'var(--cc-sky-bg)', color: SKY_DEEP }}
        >
          <ClipboardList size={19} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h3 className="text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-slate)' }}>
            What Heather read from the papers
          </h3>
          <p className="mt-0.5 max-w-[72ch] text-sm" style={{ color: GRAY }}>
            Heather builds her calls from this. Check it against the papers before you enroll.
          </p>
        </div>
      </div>
      <div className="px-6 pb-6 pt-5">
        {stale && state.status !== 'loading' && (
          <div className="cc-banner cc-banner--info mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span>The papers changed since Heather read them.</span>
            {onReadAgain ? (
              <button
                type="button"
                onClick={onReadAgain}
                className="font-semibold underline underline-offset-2"
                style={{ color: SKY_DEEP }}
              >
                Read again
              </button>
            ) : null}
          </div>
        )}
        {state.status === 'loading' && (
          <p className="text-[15px]" style={{ color: GRAY }}>
            Reading the papers...
          </p>
        )}
        {state.status === 'failed' && (
          <p className="cc-banner cc-banner--warn text-sm">
            Heather could not build a plan from these papers. Her calls will follow the condition picked on the
            earlier step. You can still enroll.
          </p>
        )}
        {plan && (
          <div className="space-y-3">
            <Row label="Condition">
              {plan.condition.named ? (
                <span>
                  {plan.condition.label}
                  {plan.condition.quote && plan.condition.quote !== plan.condition.label ? (
                    <span style={{ color: GRAY }}> (the papers say &ldquo;{plan.condition.quote}&rdquo;)</span>
                  ) : null}
                </span>
              ) : (
                <span style={{ color: GRAY }}>{plan.condition.label}</span>
              )}
            </Row>
            <Row label="Medicines">
              {plan.medicines.length === 0 ? (
                <span style={{ color: GRAY }}>None started or recommended today</span>
              ) : (
                <ul className="space-y-1.5">
                  {plan.medicines.map((m) => (
                    <li key={m.name} className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{m.name}</span>
                      <KindPill kind={m.kind} />
                      {m.howToTake ? <span style={{ color: GRAY }}>{m.howToTake}</span> : null}
                    </li>
                  ))}
                </ul>
              )}
            </Row>
            <Row label="Go to the ER for">
              {plan.keySigns.length === 0 ? (
                <span style={{ color: GRAY }}>Not recorded</span>
              ) : (
                <ul className="list-disc space-y-1 pl-5">
                  {plan.keySigns.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              )}
              {plan.otherSignCount > 0 ? (
                <p className="mt-1 text-[13px]" style={{ color: GRAY }}>
                  Plus {plan.otherSignCount} more from the papers, used if the patient asks.
                </p>
              ) : null}
              <p className="mt-1.5 text-[14px]">{plan.action}</p>
            </Row>
            <Row label="Follow-up">
              <ul className="space-y-1">
                {plan.followUpLines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </Row>
            {plan.needsRaReview ? (
              <p className="cc-banner cc-banner--info text-sm">
                Check this one closely. Heather could not match part of it to the papers (the condition, a medicine
                or the warning signs), so she left that part out or kept it general.
              </p>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
