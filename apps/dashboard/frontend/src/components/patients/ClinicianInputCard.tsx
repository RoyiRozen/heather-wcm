/**
 * Clinician input card — the capture entry point for the clinician input layer,
 * standalone from the Test Lab.
 *
 * The Test Lab (DevPatientTestingPanel) is hard-disabled in WCM builds because
 * it carries destructive dev tooling (clear-all-history, simulated clocks,
 * protocol drills). The feedback capture button lived in its header, so WCM
 * clinicians — the people whose input the layer exists to collect — had no way
 * to submit any. This card carries just the button, the modal, and the triage
 * status chip, so it can ship where the dev panel cannot.
 *
 * Outside a dev protocol-review run the modal's evidence picker is empty
 * (GET /context/:patientId returns no steps) and the feedback is submitted as
 * general, unattached-to-a-transcript input — which the modal and the submit
 * endpoint both already handle.
 */
import { useEffect, useState } from 'react';
import { CheckCircle2, LoaderCircle, MessageSquarePlus } from 'lucide-react';
import { api } from '../../api';
import ClinicianInputModal from './ClinicianInputModal';

/**
 * Mirrors requireFeedbackSubmitAccess on the API (routes/clinician-feedback.ts):
 * review-access roles plus the Test Lab's own audience. Kept in sync by hand —
 * the server is the real gate; this only decides whether to show the button.
 */
const canSubmitFeedback = () => {
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    return (
      ['admin', 'reviewer', 'developer', 'dev'].includes(user.role) ||
      user.professionalRole === 'technical_team'
    );
  } catch {
    return false;
  }
};

export default function ClinicianInputCard({ patientId }: { patientId: string }) {
  const [open, setOpen] = useState(false);
  const [tracked, setTracked] = useState<{ id: string; status: string } | null>(null);

  // Poll the submitted feedback until triage lands (or fails), so the chip can
  // flip from "Triaging…" to a link to the Product Feedback board.
  useEffect(() => {
    if (!tracked || (tracked.status !== 'submitted' && tracked.status !== 'triaging')) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const result = await api.getClinicianFeedback(tracked.id);
        if (!cancelled) setTracked({ id: tracked.id, status: result.feedback.status });
      } catch {
        /* transient — keep polling */
      }
    }, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tracked]);

  if (!canSubmitFeedback()) return null;

  return (
    <section className="cc-card overflow-hidden">
      <div
        className="flex flex-wrap items-center justify-between gap-4 p-5"
        style={{ background: 'linear-gradient(135deg, rgba(167,207,242,.22), rgba(253,182,170,.14))' }}
      >
        <div className="flex min-w-0 flex-1 gap-3">
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
            style={{ background: 'var(--cc-slate)', color: 'white' }}
          >
            <MessageSquarePlus size={18} />
          </span>
          <div className="min-w-0">
            <div className="cc-eyebrow">Clinician input</div>
            <h3 className="cc-display" style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-slate)' }}>Tell us what you noticed</h3>
            <p className="mt-0.5 max-w-[72ch] text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
              Flag what Heather got right or wrong on this patient&rsquo;s calls. Write it or dictate it &mdash;
              it&rsquo;s triaged into engineering proposals automatically.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {tracked && (tracked.status === 'submitted' || tracked.status === 'triaging') && (
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold"
              style={{ background: 'rgba(167,207,242,.22)', color: 'var(--cc-sky-deep)' }}
            >
              <LoaderCircle className="animate-spin" size={12} /> Triaging feedback…
            </span>
          )}
          {tracked?.status === 'triaged' && (
            <a
              href="/product-feedback"
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold"
              style={{ background: 'var(--cc-green-bg)', color: '#345c4c' }}
            >
              <CheckCircle2 size={12} /> Feedback triaged. View proposals
            </a>
          )}
          {tracked?.status === 'triage_failed' && (
            <span
              className="inline-flex items-center rounded-full px-3 py-1.5 text-xs font-semibold"
              style={{ background: 'var(--cc-red-bg)', color: '#8c3829' }}
            >
              Triage failed. Retry from the board
            </span>
          )}
          <button
            onClick={() => setOpen(true)}
            type="button"
            className="cc-btn cc-btn--primary min-h-[40px]"
          >
            <MessageSquarePlus size={15} /> Clinician input
          </button>
        </div>
      </div>
      {open && (
        <ClinicianInputModal
          patientId={patientId}
          runId={null}
          defaultStepId={null}
          onClose={() => setOpen(false)}
          onSubmitted={(feedbackId) => setTracked({ id: feedbackId, status: 'submitted' })}
        />
      )}
    </section>
  );
}
