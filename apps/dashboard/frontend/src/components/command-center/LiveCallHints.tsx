/**
 * Patient summary, "Live now" (FEATURE_LIVE_CALL_HINTS).
 *
 * While Heather is on a call with the patient, the top of the Patient summary
 * card shows what is happening: a short model-written note ("right now" plus
 * up to three things the patient said) and fixed-wording hints from what the
 * call has recorded (identity confirmed, topics covered, alerts raised).
 *
 * Self-hiding: renders nothing with the flag off (the endpoint 404s), when no
 * call is running, or once the call ends (the post-call summary takes over).
 * Nothing here is stored; it is a live view only.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, Check, PhoneOff, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { getPatientCallHints, type CallHint, type CallHintsUpdateEvent, type LiveCallHints as LiveView } from '../../api/call-hints';
import { dashboardWS } from '../../lib/dashboard-websocket';
import { applyLiveHintsEvent, freshnessLabel, nextHintsPollDelayMs } from '../../lib/command-center/callHints';

const SAGE = { color: '#4E8C73', bg: '#E5F0EA' };
const SAND = { color: '#B57A43', bg: '#F8EADB' };
const CORAL = { color: '#D2553F', bg: '#FBE7E0' };
const SKY = { color: 'var(--cc-sky-deep)', bg: 'var(--cc-sky-bg)' };

function hintTone(hint: CallHint) {
  if (hint.kind === 'alert') return CORAL;
  if (hint.kind === 'identity') return hint.text === 'Identity confirmed' ? SAGE : SAND;
  if (hint.kind === 'status') return SKY;
  return hint.text.endsWith('skipped') ? SAND : SAGE;
}

function HintIcon({ hint }: { hint: CallHint }) {
  const props = { size: 12, strokeWidth: 2.5, 'aria-hidden': true } as const;
  if (hint.kind === 'alert') return <AlertTriangle {...props} />;
  if (hint.kind === 'identity') return hint.text === 'Identity confirmed' ? <ShieldCheck {...props} /> : <ShieldQuestion {...props} />;
  if (hint.kind === 'status') return <PhoneOff {...props} />;
  return <Check {...props} />;
}

function LiveDot() {
  return (
    <span className="inline-flex items-center gap-1.5 font-semibold" style={{ fontSize: 12, color: CORAL.color }}>
      <span className="relative inline-flex" style={{ width: 8, height: 8 }}>
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60" style={{ background: CORAL.color }} />
        <span className="relative inline-flex rounded-full" style={{ width: 8, height: 8, background: CORAL.color }} />
      </span>
      Live now
    </span>
  );
}

export default function LiveCallHints({ patientId }: { patientId: string }) {
  const [view, setView] = useState<LiveView | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const viewRef = useRef<LiveView | null>(null);

  const commit = useCallback((next: LiveView | null) => {
    viewRef.current = next;
    setView(next);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await getPatientCallHints(patientId);
      const next = res.hints;
      if (!next) {
        commit(null);
        return;
      }
      commit(applyLiveHintsEvent(viewRef.current, next, patientId) ?? viewRef.current ?? next);
    } catch (error) {
      // Flag off (404): hide for good on this page. Anything else: keep what is shown.
      if ((error as { status?: number })?.status === 404) {
        setEnabled(false);
        commit(null);
      }
    }
  }, [patientId, commit]);

  useEffect(() => {
    commit(null);
    setEnabled(true);
    void load();
  }, [patientId, load, commit]);

  useEffect(() => {
    if (!enabled) return;
    dashboardWS.connect().catch(() => {
      // The card polls too.
    });
    return dashboardWS.on('call_hints:update', (payload: CallHintsUpdateEvent) => {
      const next = applyLiveHintsEvent(viewRef.current, payload, patientId);
      if (next) commit(next);
    });
  }, [enabled, patientId, commit]);

  useEffect(() => {
    if (!enabled) return;
    const id = window.setTimeout(() => void load(), nextHintsPollDelayMs(view));
    return () => window.clearTimeout(id);
  }, [enabled, view, load]);

  // Keeps "updated 2 min ago" honest between events.
  useEffect(() => {
    if (!view?.live) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [view?.live]);

  const show = enabled && view?.live && (view.gist || view.hints.length > 0);

  return (
    <AnimatePresence initial={false}>
      {show && view && (
        <motion.section
          key="live-call-hints"
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
          className="mb-4 rounded-xl p-3.5"
          style={{ background: 'var(--cc-sky-bg)', border: '1px solid var(--cc-sky)' }}
          aria-live="polite"
          aria-label="What is happening on the call now"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <LiveDot />
            <span style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
              {view.channel === 'web' ? 'Web call' : 'Phone call'} · updated {freshnessLabel(view.updatedAt, nowMs)}
            </span>
          </div>

          {view.gist && (
            <div className="mb-2.5">
              {view.gist.now && (
                <p style={{ fontSize: 14, fontWeight: 600, color: 'var(--cc-ink)', lineHeight: 1.4 }}>{view.gist.now}</p>
              )}
              {view.gist.points.length > 0 && (
                <ul className="mt-1.5 space-y-1">
                  {view.gist.points.map((point) => (
                    <li key={point} className="flex gap-2" style={{ fontSize: 13, color: 'var(--cc-ink)', lineHeight: 1.4 }}>
                      <span aria-hidden style={{ color: 'var(--cc-sky-deep)' }}>•</span>
                      <span className="min-w-0 break-words">{point}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {view.hints.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              <AnimatePresence initial={false}>
                {view.hints.map((hint) => {
                  const tone = hintTone(hint);
                  return (
                    <motion.li
                      key={hint.key}
                      layout
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.25 }}
                      className="inline-flex items-center gap-1 rounded-full font-semibold"
                      style={{ fontSize: 12, padding: '3px 10px', color: tone.color, background: tone.bg }}
                    >
                      <HintIcon hint={hint} />
                      {hint.text}
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </ul>
          )}

          {view.gist && (
            <p className="mt-2" style={{ fontSize: 11, color: 'var(--cc-ink-soft)' }}>
              Live note written by AI from the conversation. The full summary replaces it when the call ends.
            </p>
          )}
        </motion.section>
      )}
    </AnimatePresence>
  );
}
