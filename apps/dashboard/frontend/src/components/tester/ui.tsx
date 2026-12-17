/**
 * Tester workflow (/try): the shared look. MedComm brand: the white, Sky and
 * Peach wash, the Coral to Lavender to Sky waves, Poppins, warm status colors.
 * Phone first: one column, large touch targets, 16px inputs (no iOS zoom).
 */
import { motion, useReducedMotion } from 'framer-motion';
import { useEffect, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { stepCopyFor, type JourneyNodeState } from '../../lib/tester/flow';
import type { TesterProgram } from '../../lib/tester/types';
import { C, FONT } from './palette';
import './tester-motion.css';

function Waves() {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 h-[96px] overflow-hidden" aria-hidden>
      <svg viewBox="0 0 1536 90" fill="none" preserveAspectRatio="none" className="h-full w-full">
        <defs>
          <linearGradient id="tw0" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#F27F68" stopOpacity=".50" />
            <stop offset="50%" stopColor="#BBBAD9" stopOpacity=".42" />
            <stop offset="100%" stopColor="#A7CFF2" stopOpacity=".40" />
          </linearGradient>
          <linearGradient id="tw1" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#F27F68" stopOpacity=".34" />
            <stop offset="55%" stopColor="#BBBAD9" stopOpacity=".28" />
            <stop offset="100%" stopColor="#A7CFF2" stopOpacity=".24" />
          </linearGradient>
          <linearGradient id="tw2" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#F27F68" stopOpacity=".20" />
            <stop offset="60%" stopColor="#BBBAD9" stopOpacity=".15" />
            <stop offset="100%" stopColor="#A7CFF2" stopOpacity=".12" />
          </linearGradient>
        </defs>
        <path d="M0 0H1536V16C1420 24,1280 12,1060 22C840 30,680 18,480 26C280 33,140 20,0 28Z" fill="url(#tw0)" />
        <path d="M0 0H1536V30C1500 40,1350 28,1200 36C960 46,720 32,480 42C240 50,100 38,0 44Z" fill="url(#tw1)" />
        <path d="M0 0H1536V48C1440 58,1250 46,1036 55C800 64,550 50,360 58C180 65,80 54,0 62Z" fill="url(#tw2)" />
      </svg>
    </div>
  );
}

export function TesterShell({
  children,
  progress,
  onOpenPapers,
  onBack,
  onRestart,
  lockHeight,
}: {
  children: ReactNode;
  /** 0 to 1, or null to hide the bar (before sign-up). */
  progress: number | null;
  onOpenPapers?: () => void;
  /** Shown as a back arrow beside the logo when there is somewhere to go back to. */
  onBack?: () => void;
  /** Shown as a round "start over" button beside My papers. */
  onRestart?: () => void;
  /**
   * Exactly one screen tall, with the page itself not scrolling: for a screen
   * that scrolls inside its own box (the transcript review).
   */
  lockHeight?: boolean;
}) {
  return (
    <div
      className={`relative w-full overflow-x-hidden ${lockHeight ? 'h-[100dvh] overflow-y-hidden' : 'min-h-[100dvh]'}`}
      style={{
        fontFamily: FONT,
        color: C.ink,
        background: 'linear-gradient(180deg, #FFFFFF 0%, #F6FAFE 38%, rgba(175,207,241,0.42) 72%, rgba(253,182,170,0.40) 100%)',
      }}
    >
      <Waves />
      <div
        className={`relative mx-auto flex w-full max-w-[520px] flex-col px-5 ${lockHeight ? 'h-[100dvh]' : 'min-h-[100dvh]'}`}
        style={{ paddingTop: 'max(18px, env(safe-area-inset-top))', paddingBottom: 'max(20px, env(safe-area-inset-bottom))' }}
      >
        <header className="flex h-12 items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {onBack ? (
              <button
                type="button"
                onClick={onBack}
                aria-label="Back"
                className="flex h-10 w-10 items-center justify-center rounded-full bg-white transition active:scale-[0.94]"
                style={{ color: C.skyDeep, boxShadow: '0 1px 2px rgba(31,42,55,0.08), 0 6px 16px -10px rgba(31,42,55,0.35)' }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M15 5l-7 7 7 7" />
                </svg>
              </button>
            ) : null}
            <div
              className="flex h-10 items-center rounded-full bg-white px-3.5"
              style={{ boxShadow: '0 1px 2px rgba(31,42,55,0.08), 0 6px 16px -10px rgba(31,42,55,0.35)' }}
            >
              <img src="/landing-page/medcomm-logo-coral.svg" alt="MedComm" className="h-6 w-auto" />
            </div>
          </div>
          <div className="flex items-center gap-2">
            {onRestart ? (
              <button
                type="button"
                onClick={onRestart}
                aria-label="Start over"
                title="Start over"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition active:scale-[0.94]"
                style={{ background: 'rgba(255,255,255,0.85)', color: C.skyDeep, boxShadow: '0 1px 2px rgba(31,42,55,0.08), inset 0 0 0 1px rgba(78,123,166,0.22)' }}
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                </svg>
              </button>
            ) : null}
            {onOpenPapers ? (
              <button
                type="button"
                onClick={onOpenPapers}
                className="flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[13px] font-semibold transition active:scale-[0.97]"
                style={{ background: 'rgba(255,255,255,0.85)', color: C.skyDeep, boxShadow: '0 1px 2px rgba(31,42,55,0.08), inset 0 0 0 1px rgba(78,123,166,0.22)' }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
                  <path d="M14 3v5h5M9 13h6M9 17h6" />
                </svg>
                My papers
              </button>
            ) : null}
          </div>
        </header>
        {progress !== null ? (
          <div className="mt-2 h-1 w-full overflow-hidden rounded-full" style={{ background: 'rgba(78,123,166,0.14)' }} aria-hidden>
            <motion.div
              className="h-full rounded-full"
              style={{ background: `linear-gradient(90deg, ${C.coral}, ${C.lavender}, ${C.sky})` }}
              initial={false}
              animate={{ width: `${Math.max(4, Math.round(progress * 100))}%` }}
              transition={{ type: 'spring', stiffness: 120, damping: 22 }}
            />
          </div>
        ) : null}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col pt-5">{children}</main>
      </div>
    </div>
  );
}

/** One screen entering and leaving: a short slide and fade (a plain fade when motion is reduced). */
export function ScreenMotion({ children, screenKey }: { children: ReactNode; screenKey: string }) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      key={screenKey}
      className="flex min-h-0 flex-1 flex-col"
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 18, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: -14, scale: 0.99 }}
      transition={{ duration: reduce ? 0.15 : 0.38, ease: [0.22, 0.8, 0.26, 1] }}
    >
      {children}
    </motion.div>
  );
}

export function Card({ children, className = '', tone }: { children: ReactNode; className?: string; tone?: 'plain' | 'soft' }) {
  return (
    <div
      className={`min-w-0 rounded-[22px] p-5 ${className}`}
      style={{
        background: tone === 'soft' ? 'rgba(255,255,255,0.72)' : C.card,
        boxShadow: '0 1px 2px rgba(31,42,55,0.05), 0 10px 30px -14px rgba(78,123,166,0.32)',
        border: '1px solid rgba(255,255,255,0.9)',
      }}
    >
      {children}
    </div>
  );
}

export function Eyebrow({ children, color = C.skyDeep }: { children: ReactNode; color?: string }) {
  return (
    <div className="text-[11.5px] font-semibold uppercase tracking-[0.12em]" style={{ color }}>
      {children}
    </div>
  );
}

export function Title({ children }: { children: ReactNode }) {
  return (
    <h1 className="mt-1.5 text-[25px] font-semibold leading-[1.2] tracking-[-0.01em]" style={{ color: C.ink }}>
      {children}
    </h1>
  );
}

export function Lead({ children }: { children: ReactNode }) {
  return (
    <p className="mt-2.5 text-[15px] leading-[1.6]" style={{ color: C.body }}>
      {children}
    </p>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean };

export function PrimaryButton({ children, busy, disabled, className = '', ...rest }: ButtonProps) {
  const off = disabled || busy;
  return (
    <button
      type="button"
      {...rest}
      disabled={off}
      className={`relative flex h-[54px] w-full items-center justify-center gap-2 rounded-full text-[16px] font-semibold text-white transition active:scale-[0.985] disabled:cursor-not-allowed ${className}`}
      style={{
        background: off ? '#D9B6AE' : `linear-gradient(135deg, ${C.coral} 0%, ${C.coralDeep} 100%)`,
        boxShadow: off ? 'none' : '0 10px 24px -10px rgba(210,85,63,0.65)',
      }}
    >
      {busy ? (
        <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-label="Working" />
      ) : (
        children
      )}
    </button>
  );
}

export function GhostButton({ children, className = '', ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...rest}
      className={`flex h-[48px] w-full items-center justify-center gap-2 rounded-full text-[15px] font-semibold transition active:scale-[0.985] disabled:opacity-50 ${className}`}
      style={{ color: C.skyDeep, background: 'rgba(255,255,255,0.7)', boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.28)' }}
    >
      {children}
    </button>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <motion.div
      role="alert"
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      className="mt-3 rounded-2xl px-4 py-3 text-[13.5px] leading-[1.5]"
      style={{ background: C.coralTint, color: '#8C3423' }}
    >
      {children}
    </motion.div>
  );
}

function NodeDot({ state, number }: { state: JourneyNodeState; number: number }) {
  const active = state === 'active';
  const done = state === 'done';
  return (
    <div className="relative flex h-11 w-11 items-center justify-center">
      {active ? <span className="tester-pulse absolute inset-0 rounded-full" style={{ background: C.coral }} aria-hidden /> : null}
      <motion.div
        className="relative flex h-11 w-11 items-center justify-center rounded-full text-[15px] font-semibold"
        initial={false}
        animate={{
          backgroundColor: done ? C.sage : active ? C.coralDeep : '#FFFFFF',
          color: done || active ? '#FFFFFF' : C.muted,
          boxShadow: done || active ? '0 6px 16px -6px rgba(31,42,55,0.35)' : 'inset 0 0 0 1.5px #CFD8E3',
        }}
        transition={{ duration: 0.35 }}
      >
        {done ? (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <motion.path d="M5 12.5l4.5 4.5L19 7.5" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.4, delay: 0.1 }} />
          </svg>
        ) : state === 'locked' ? (
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="5" y="11" width="14" height="9" rx="2" />
            <path d="M8 11V8a4 4 0 0 1 8 0v3" />
          </svg>
        ) : (
          number
        )}
      </motion.div>
    </div>
  );
}

/**
 * The journey: node 1 (teach-back at discharge), a line, node 2 (check-in at
 * home). The line fills as the tester moves on; a locked node shows a lock.
 */
export function JourneyLine({
  first,
  second,
  fill,
  selected,
  onSelect,
  compact,
  program,
}: {
  first: JourneyNodeState;
  second: JourneyNodeState;
  fill: number;
  selected?: 1 | 2;
  onSelect?: (node: 1 | 2) => void;
  compact?: boolean;
  /** Dec 16, 2026: heart failure runs name their own two calls. */
  program?: TesterProgram;
}) {
  const one = stepCopyFor('teach_back', program);
  const two = stepCopyFor('follow_up', program);
  const nodes: Array<{ n: 1 | 2; state: JourneyNodeState; label: string; where: string }> = [
    { n: 1, state: first, label: one.node, where: one.where },
    { n: 2, state: second, label: two.node, where: two.where },
  ];
  return (
    <div className="relative" role="group" aria-label="Your two calls">
      <div className="absolute left-[calc(25%)] right-[calc(25%)] top-[21px] h-[3px] rounded-full" style={{ background: '#D8E1EC' }} aria-hidden>
        <motion.div
          className="h-full rounded-full"
          style={{ background: `linear-gradient(90deg, ${C.sage}, ${C.coral})`, transformOrigin: 'left' }}
          initial={false}
          animate={{ width: `${Math.round(Math.min(1, Math.max(0, fill)) * 100)}%` }}
          transition={{ duration: 0.9, ease: [0.22, 0.8, 0.26, 1] }}
        />
      </div>
      <div className="relative grid grid-cols-2">
        {nodes.map((node) => {
          const isSelected = selected === node.n;
          const body = (
            <>
              <NodeDot state={node.state} number={node.n} />
              <div className={`${compact ? 'mt-1.5' : 'mt-2.5'} text-[14px] font-semibold`} style={{ color: node.state === 'locked' ? C.muted : C.ink }}>
                {node.label}
              </div>
              <div className="text-[12px] leading-[1.35]" style={{ color: C.muted }}>
                {node.where}
              </div>
              {onSelect ? (
                <motion.div
                  className="mt-2 h-[3px] w-8 rounded-full"
                  initial={false}
                  animate={{ opacity: isSelected ? 1 : 0, scaleX: isSelected ? 1 : 0.4 }}
                  style={{ background: C.skyDeep }}
                />
              ) : null}
            </>
          );
          return onSelect ? (
            <button
              key={node.n}
              type="button"
              onClick={() => onSelect(node.n)}
              aria-pressed={isSelected}
              className="flex flex-col items-center rounded-2xl px-2 pb-1 pt-0 text-center transition active:scale-[0.98]"
            >
              {body}
            </button>
          ) : (
            <div key={node.n} className="flex flex-col items-center px-2 text-center">
              {body}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * An overlay panel that is always whole inside the screen: a sheet that rises
 * from the bottom on a phone, a centered card with a margin on a wider screen.
 * Its size is a share of the overlay itself (which fills the visible screen),
 * so it never depends on viewport units a browser may measure differently, and
 * only its body scrolls. The page behind does not scroll while it is open.
 */
export function BottomSheet({
  open,
  onClose,
  title,
  children,
  tall,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  tall?: boolean;
}) {
  const reduce = useReducedMotion();

  useEffect(() => {
    if (!open) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6"
      style={{ fontFamily: FONT, height: '100dvh' }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <motion.button
        type="button"
        aria-label="Close"
        className="absolute inset-0"
        style={{ background: 'rgba(31,42,55,0.42)' }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        onClick={onClose}
      />
      <motion.div
        className={`relative flex w-full min-w-0 max-w-[560px] flex-col overflow-hidden rounded-t-[26px] sm:rounded-[26px] ${
          tall ? 'h-[92%] sm:h-auto' : ''
        } max-h-[92%] sm:max-h-full`}
        style={{
          background: '#FBFCFE',
          boxShadow: '0 -18px 50px -20px rgba(31,42,55,0.45)',
        }}
        initial={reduce ? { opacity: 0 } : { y: 40, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 260, damping: 30 }}
      >
        <div className="relative flex shrink-0 items-center justify-between px-5 pb-2 pt-3">
          <div className="absolute left-1/2 top-2 h-1 w-10 -translate-x-1/2 rounded-full sm:hidden" style={{ background: '#D5DCE5' }} aria-hidden />
          <div className="pt-3 text-[16px] font-semibold" style={{ color: C.ink }}>
            {title}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="mt-3 flex h-9 w-9 items-center justify-center rounded-full"
            style={{ background: '#EEF1F5', color: C.body }}
            aria-label="Close"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-5 pt-1"
          style={{ paddingBottom: 'max(20px, env(safe-area-inset-bottom))' }}
        >
          {children}
        </div>
      </motion.div>
    </div>
  );
}
