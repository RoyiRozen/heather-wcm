/**
 * Patient summary: the symptom check chip (FEATURE_SYMPTOM_CHECK, sibling
 * Wave 6.3).
 *
 * While Heather is checking a symptom before any alert, the top of the
 * Patient summary card shows "Checking: chest pain, question 2 of up to 7".
 * Below it, the last few decided checks, a GREEN shown as "Noted, no alert".
 *
 * Self-hiding: renders nothing with the flag off (the endpoint 404s) or when
 * there is nothing open or recent. Every word comes from the server.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { HeartPulse } from 'lucide-react';
import { getPatientSymptomChecks, type PatientSymptomChecks } from '../../api/symptom-checks';
import {
  channelWords,
  hasSomethingToShow,
  nextSymptomCheckPollDelayMs,
  OPEN_TONE,
  outcomeTone,
  whenLabel,
} from '../../lib/command-center/symptomCheckChip';

export default function SymptomCheckChip({ patientId }: { patientId: string }) {
  const [view, setView] = useState<PatientSymptomChecks | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const next = await getPatientSymptomChecks(patientId);
      if (!alive.current) return;
      setView(next);
      setNowMs(Date.now());
    } catch (error) {
      // Flag off (404): hide for good on this page. Anything else: keep what is shown.
      if ((error as { status?: number })?.status === 404 && alive.current) {
        setEnabled(false);
        setView(null);
      }
    }
  }, [patientId]);

  useEffect(() => {
    alive.current = true;
    setView(null);
    setEnabled(true);
    void load();
    return () => {
      alive.current = false;
    };
  }, [patientId, load]);

  useEffect(() => {
    if (!enabled) return;
    const id = window.setTimeout(() => void load(), nextSymptomCheckPollDelayMs(view));
    return () => window.clearTimeout(id);
  }, [enabled, view, load]);

  const show = enabled && hasSomethingToShow(view);

  return (
    <AnimatePresence initial={false}>
      {show && view && (
        <motion.section
          key="symptom-check-chip"
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
          className="mb-4"
          aria-live="polite"
          aria-label="Symptom checks"
        >
          {view.open && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span
                className="inline-flex items-center gap-1.5 rounded-full font-semibold"
                style={{ fontSize: 12, padding: '4px 11px', color: OPEN_TONE.color, background: OPEN_TONE.bg }}
              >
                <HeartPulse size={13} strokeWidth={2.5} aria-hidden />
                {view.open.label}
              </span>
              <span style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
                {channelWords(view.open.channel)} · started {whenLabel(view.open.startedAt, nowMs)}
              </span>
            </div>
          )}
          {view.recent.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {view.recent.map((r) => {
                const tone = outcomeTone(r.outcome);
                return (
                  <li
                    key={r.checkId}
                    className="inline-flex items-center gap-1 rounded-full font-semibold"
                    style={{ fontSize: 12, padding: '3px 10px', color: tone.color, background: tone.bg }}
                    title={`${channelWords(r.channel)}, ${whenLabel(r.at, nowMs)}`}
                  >
                    <span style={{ textTransform: 'capitalize' }}>{r.familyLabel}</span>
                    <span aria-hidden>·</span>
                    {r.label}
                  </li>
                );
              })}
            </ul>
          )}
        </motion.section>
      )}
    </AnimatePresence>
  );
}
