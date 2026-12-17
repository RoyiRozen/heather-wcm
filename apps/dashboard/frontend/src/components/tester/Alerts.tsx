/**
 * Tester workflow (/try): the alerts Heather raised, as the care team would
 * see them. A pop-up the moment a new one appears (during the call the page
 * checks every few seconds), and a short summary where the tester judges the
 * call. Red is an emergency (911 now), yellow is urgent (same day).
 *
 * These are test patients: their alerts never reach a real clinician.
 */
import { AnimatePresence, motion } from 'framer-motion';
import { useEffect, useRef, useState } from 'react';
import type { TesterAlertView, TesterAlertZone, TesterSessionView } from '../../lib/tester/types';
import { C } from './palette';

const ZONE_STYLE: Record<TesterAlertZone, { color: string; fill: string; ring: string; name: string }> = {
  red: { color: '#B4432F', fill: '#FBE7E0', ring: 'rgba(210,85,63,0.35)', name: 'Red' },
  yellow: { color: C.sand, fill: C.sandTint, ring: 'rgba(181,122,67,0.35)', name: 'Yellow' },
};

function AlertIcon({ color, size = 18 }: { color: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  );
}

/** "Yellow alert · Urgent" with its colour. */
export function AlertBadge({ alert }: { alert: Pick<TesterAlertView, 'zone' | 'levelLabel'> }) {
  const style = ZONE_STYLE[alert.zone];
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-[3px] text-[12px] font-semibold"
      style={{ background: style.fill, color: style.color }}
    >
      <span className="h-2 w-2 rounded-full" style={{ background: style.color }} aria-hidden />
      {style.name} alert · {alert.levelLabel}
    </span>
  );
}

/** What Heather raised on one call, or that she raised nothing. */
export function AlertsSummary({ alerts, compact }: { alerts: TesterAlertView[]; compact?: boolean }) {
  if (alerts.length === 0) {
    return (
      <div
        className="flex items-center gap-2 rounded-2xl px-3.5 py-2.5 text-[13px]"
        style={{ background: 'rgba(255,255,255,0.75)', color: C.body, boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.16)' }}
      >
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: C.sage }} aria-hidden />
        Heather raised no alert on this call.
      </div>
    );
  }
  return (
    <div
      className="rounded-2xl px-3.5 py-3"
      style={{ background: 'rgba(255,255,255,0.85)', boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.16)' }}
    >
      <div className="text-[11.5px] font-semibold uppercase tracking-[0.1em]" style={{ color: C.muted }}>
        {alerts.length === 1 ? 'Heather raised an alert' : `Heather raised ${alerts.length} alerts`}
      </div>
      <ul className="mt-2 space-y-2">
        {alerts.map((alert) => (
          <li key={alert.id}>
            <div className="flex flex-wrap items-center gap-2">
              <AlertBadge alert={alert} />
              <span className="text-[13.5px] font-medium" style={{ color: C.ink }}>
                {alert.topic}
              </span>
            </div>
            {!compact && alert.reason ? (
              <div className="mt-1 text-[12.5px] leading-[1.5]" style={{ color: C.body }}>
                {alert.reason}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

const TOAST_MS = 9000;

/**
 * A pop-up for each alert that appears while the page is open. Alerts already
 * on the calls when the page loads are not popped again.
 */
export function AlertToasts({ session }: { session: TesterSessionView | null }) {
  const seen = useRef<Set<string> | null>(null);
  const [toasts, setToasts] = useState<TesterAlertView[]>([]);

  useEffect(() => {
    if (!session) return;
    const byId = new Map<string, TesterAlertView>();
    for (const step of ['teach_back', 'follow_up'] as const) {
      const view = session.steps[step];
      for (const call of [view.current, view.review]) for (const alert of call?.alerts ?? []) byId.set(alert.id, alert);
    }
    const all = [...byId.values()];
    if (seen.current === null) {
      seen.current = new Set(all.map((alert) => alert.id));
      return;
    }
    const fresh = all.filter((alert) => !seen.current?.has(alert.id));
    if (fresh.length === 0) return;
    for (const alert of fresh) seen.current.add(alert.id);
    setToasts((current) => [...current, ...fresh].slice(-3));
    for (const alert of fresh) {
      window.setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== alert.id)), TOAST_MS);
    }
    try {
      navigator.vibrate?.(fresh.some((alert) => alert.zone === 'red') ? [120, 80, 120] : 120);
    } catch {
      // Not every browser lets a page vibrate.
    }
  }, [session]);

  return (
    <div
      className="pointer-events-none fixed inset-x-0 z-40 mx-auto flex w-full max-w-[520px] flex-col gap-2 px-4"
      style={{ top: 'max(12px, env(safe-area-inset-top))' }}
      aria-live="assertive"
    >
      <AnimatePresence initial={false}>
        {toasts.map((alert) => {
          const style = ZONE_STYLE[alert.zone];
          return (
            <motion.button
              key={alert.id}
              type="button"
              layout
              onClick={() => setToasts((current) => current.filter((toast) => toast.id !== alert.id))}
              initial={{ opacity: 0, y: -24, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -16, scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 380, damping: 30 }}
              className="pointer-events-auto flex w-full items-start gap-3 rounded-2xl bg-white px-4 py-3 text-left"
              style={{ boxShadow: `0 0 0 1.5px ${style.color}, 0 14px 30px -12px ${style.ring}`, fontFamily: "'Poppins', Arial, sans-serif" }}
              aria-label={`${style.name} alert, ${alert.levelLabel}: ${alert.topic}. Tap to dismiss.`}
            >
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full" style={{ background: style.fill }}>
                <AlertIcon color={style.color} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13.5px] font-semibold" style={{ color: style.color }}>
                  {style.name} alert · {alert.levelLabel}
                </span>
                <span className="block text-[14px] font-medium" style={{ color: C.ink }}>
                  {alert.topic}
                </span>
                {alert.reason ? (
                  <span className="mt-0.5 block text-[12.5px] leading-[1.45]" style={{ color: C.body }}>
                    {alert.reason}
                  </span>
                ) : null}
                <span className="mt-1 block text-[11.5px]" style={{ color: C.muted }}>
                  Heather raised this for the care team. In this test it never reaches a real clinician.
                </span>
              </span>
            </motion.button>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
