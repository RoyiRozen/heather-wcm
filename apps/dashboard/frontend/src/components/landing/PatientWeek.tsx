import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { AnimatePresence, motion, useInView } from 'framer-motion';
import {
  BellRing,
  CalendarCheck2,
  Check,
  ChevronLeft,
  ChevronRight,
  Hospital,
  MessageSquareText,
  Pause,
  Phone,
  PhoneOutgoing,
  Play,
  Stethoscope,
  User,
  type LucideIcon,
} from 'lucide-react';
import { C } from './theme';
import { HEATHER_ROLE, JOURNEY, type Actor, type Channel, type JourneyStep } from './content';

/**
 * "One patient. Seven days. One closed loop."
 *
 * One component, two cuts: the full week (solution section) and a four-step
 * short cut (hero card). Rules it keeps:
 *  - every step is in the DOM as text at all times, so the prerendered HTML,
 *    screen readers and no-JS visitors get the whole story;
 *  - nothing changes size while it plays, so there is no layout shift;
 *  - with reduced motion (and on the server) it renders the finished state.
 */

const CHANNEL_STYLE: Record<Channel, { icon: LucideIcon; fg: string; bg: string }> = {
  'call-patient': { icon: Phone, fg: C.skyDeep, bg: C.skyBg },
  text: { icon: MessageSquareText, fg: '#6F6EA8', bg: '#EDEDF6' },
  'call-clinic': { icon: PhoneOutgoing, fg: C.sand, bg: C.sandBg },
  alert: { icon: BellRing, fg: C.coralDeep, bg: C.coralBg },
  visit: { icon: CalendarCheck2, fg: C.sage, bg: C.sageBg },
};

const ACTOR_LABEL: Record<Actor, string> = {
  patient: 'Rosa',
  heather: 'Heather',
  clinic: 'Clinic',
  team: 'Care team',
};

const EASE = [0.22, 1, 0.36, 1] as const;

function prefersMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function usePatientWeek(count: number, stepMs: number, endPauseMs: number) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inView = useInView(rootRef, { amount: 0.3 });
  const last = count - 1;
  // Server render and reduced motion: the finished state, nothing moves.
  const [animated] = useState(prefersMotion);
  const [step, setStep] = useState(animated ? -1 : last);
  const [playing, setPlaying] = useState(animated);
  const [announce, setAnnounce] = useState('');

  useEffect(() => {
    if (!animated || !playing || !inView) return;
    const delay = step < 0 ? 350 : step >= last ? endPauseMs : stepMs;
    const timer = window.setTimeout(() => {
      setStep((current) => (current >= last ? 0 : current + 1));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [animated, playing, inView, step, last, stepMs, endPauseMs]);

  const goTo = useCallback(
    (index: number) => {
      const next = Math.min(Math.max(index, 0), last);
      setPlaying(false);
      setStep(next);
      setAnnounce(`Step ${next + 1} of ${count}`);
    },
    [count, last]
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        goTo(Math.max(step, 0) + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        goTo(Math.max(step, 0) - 1);
      } else if ((event.key === ' ' || event.key === 'Enter') && event.target === event.currentTarget && animated) {
        event.preventDefault();
        setPlaying((current) => !current);
      }
    },
    [animated, goTo, step]
  );

  return {
    rootRef,
    animated,
    step,
    shown: Math.max(step, 0),
    playing,
    togglePlaying: () => setPlaying((current) => !current),
    goTo,
    onKeyDown,
    announce,
    revealed: (index: number) => !animated || index <= step,
  };
}

function ControlButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex h-9 w-9 items-center justify-center rounded-full border bg-white transition-colors hover:bg-[#F7F7F8] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#4E7BA6]"
      style={{ borderColor: C.line, color: C.ink }}
    >
      {children}
    </button>
  );
}

function ResultChip({ text, visible, animated }: { text: string; visible: boolean; animated: boolean }) {
  return (
    <motion.span
      initial={false}
      animate={{ opacity: visible ? 1 : 0, scale: visible ? 1 : 0.92 }}
      transition={{ duration: animated ? 0.35 : 0, ease: EASE }}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold"
      style={{ background: C.sageBg, color: C.sage }}
    >
      <Check size={12} strokeWidth={2.6} aria-hidden="true" />
      {text}
    </motion.span>
  );
}

/* ───────────────────────────── stage (md and up) ───────────────────────────── */

const NODE: Record<Actor, { x: number; y: number }> = {
  patient: { x: 62, y: 100 },
  heather: { x: 200, y: 100 },
  clinic: { x: 338, y: 44 },
  team: { x: 338, y: 156 },
};
const NODE_R = 26;

/**
 * Control point of a link. Two links cross Heather unless they curve around her.
 * When a step has two links between the same pair (a message and its reply),
 * each bends to its own side so both arrows can be read.
 */
function controlPoint(from: Actor, to: Actor, paired: boolean): { x: number; y: number } {
  const a = NODE[from];
  const b = NODE[to];
  const pair = [from, to].sort().join('-');
  if (pair === 'patient-team') return { x: 190, y: 236 };
  if (pair === 'clinic-patient') return { x: 196, y: -18 };
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  if (!paired) return mid;
  // perpendicular to the direction of travel, so the reply bends the other way
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x: mid.x + ((b.y - a.y) / length) * 38, y: mid.y - ((b.x - a.x) / length) * 38 };
}

function linkGeometry(from: Actor, to: Actor, paired = false) {
  const a = NODE[from];
  const b = NODE[to];
  const c = controlPoint(from, to, paired);
  const at = (t: number) => ({
    x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * c.x + t * t * b.x,
    y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * c.y + t * t * b.y,
  });
  // Keep only the part of the curve between the two node edges, so every arrow
  // visibly leaves one circle and points at the other.
  const dense = Array.from({ length: 61 }, (_, i) => at(i / 60));
  const outside = dense.filter(
    (p) => Math.hypot(p.x - a.x, p.y - a.y) > NODE_R + 5 && Math.hypot(p.x - b.x, p.y - b.y) > NODE_R + 9
  );
  const points = Array.from({ length: 15 }, (_, i) => outside[Math.round((i / 14) * (outside.length - 1))]);
  const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  // The label sits just off the line (on the outside of a curve), so it never hides the arrow.
  const straightMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  let nx = c.x - straightMid.x;
  let ny = c.y - straightMid.y;
  if (Math.hypot(nx, ny) < 1) {
    // a straight link: step off to the side that points up the page
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    nx = (b.y - a.y) / length;
    ny = -(b.x - a.x) / length;
    if (ny > 0) {
      nx = -nx;
      ny = -ny;
    }
  }
  const scale = 15 / (Math.hypot(nx, ny) || 1);
  const onCurve = at(0.5);
  const mid = { x: onCurve.x + nx * scale, y: onCurve.y + ny * scale };
  return { d, xs: points.map((p) => p.x), ys: points.map((p) => p.y), mid };
}

const BASE_LINKS: Array<[Actor, Actor]> = [
  ['patient', 'heather'],
  ['heather', 'clinic'],
  ['heather', 'team'],
];

function StageDiagram({ step, animated }: { step: JourneyStep; animated: boolean }) {
  const active = new Set<Actor>(step.links.flatMap((link) => [link.from, link.to]));
  const base = useMemo(() => BASE_LINKS.map(([from, to]) => ({ key: `${from}-${to}`, ...linkGeometry(from, to) })), []);
  const live = useMemo(
    () =>
      step.links.map((link) => {
        const paired = step.links.some((other) => other !== link && other.from === link.to && other.to === link.from);
        return { key: `${step.id}-${link.from}-${link.to}`, label: link.label, ...linkGeometry(link.from, link.to, paired) };
      }),
    [step]
  );

  const node = (actor: Actor, Icon: LucideIcon | null) => {
    const { x, y } = NODE[actor];
    const on = active.has(actor);
    const isHeather = actor === 'heather';
    return (
      <g key={actor}>
        <motion.circle
          cx={x}
          cy={y}
          r={NODE_R}
          initial={false}
          animate={{ scale: on ? 1.06 : 1 }}
          transition={{ duration: animated ? 0.4 : 0, ease: EASE }}
          style={{ transformOrigin: `${x}px ${y}px` }}
          fill={isHeather ? C.coral : '#FFFFFF'}
          stroke={isHeather ? C.coral : on ? C.skyDeep : 'rgba(17,17,17,.14)'}
          strokeWidth={on ? 2.5 : 1.5}
        />
        {Icon ? (
          <Icon x={x - 11} y={y - 11} width={22} height={22} color={on ? C.skyDeep : C.grayFaint} strokeWidth={1.8} />
        ) : (
          <text x={x} y={y + 7} textAnchor="middle" fontSize="20" fontWeight="600" fill={C.ink} fontFamily="Poppins, Arial, sans-serif">
            H
          </text>
        )}
        <text
          x={x}
          y={y + NODE_R + 18}
          textAnchor="middle"
          fontSize="12.5"
          fontWeight={on ? 600 : 500}
          fill={on ? C.ink : C.grayFaint}
          fontFamily="Poppins, Arial, sans-serif"
        >
          {ACTOR_LABEL[actor]}
        </text>
      </g>
    );
  };

  return (
    <svg viewBox="0 0 400 212" className="block h-auto w-full" role="presentation" aria-hidden="true">
      {base.map((link) => (
        <path key={link.key} d={link.d} stroke="rgba(17,17,17,.12)" strokeWidth="1.5" strokeDasharray="3 5" fill="none" />
      ))}
      <defs>
        <marker id="pw-arrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
          <path d="M0 0.8L9.5 5L0 9.2z" fill={C.coralDeep} />
        </marker>
      </defs>
      {live.map((link, index) => {
        const text = live.length > 1 ? `${index + 1}. ${link.label}` : link.label;
        const width = text.length * 6.1 + 16;
        const delay = animated ? index * 0.7 : 0;
        return (
          <g key={link.key}>
            <motion.path
              d={link.d}
              stroke={C.coralDeep}
              strokeWidth="2.25"
              strokeLinecap="round"
              fill="none"
              markerEnd="url(#pw-arrow)"
              initial={animated ? { pathLength: 0, opacity: 0 } : false}
              animate={{ pathLength: 1, opacity: 1 }}
              transition={{ duration: animated ? 0.55 : 0, delay, ease: EASE }}
            />
            {animated && (
              <motion.circle
                r="4"
                fill={C.coral}
                initial={{ cx: link.xs[0], cy: link.ys[0], opacity: 0 }}
                animate={{ cx: link.xs, cy: link.ys, opacity: [0, 1, 1, 0] }}
                transition={{
                  duration: 1.5,
                  delay: 0.3 + delay,
                  repeat: Infinity,
                  repeatDelay: 0.6,
                  ease: 'easeInOut',
                  opacity: { duration: 1.5, delay: 0.3 + delay, repeat: Infinity, repeatDelay: 0.6, times: [0, 0.15, 0.85, 1] },
                }}
              />
            )}
            <motion.g
              initial={animated ? { opacity: 0 } : false}
              animate={{ opacity: 1 }}
              transition={{ duration: animated ? 0.35 : 0, delay: animated ? delay + 0.25 : 0 }}
            >
              <rect
                x={link.mid.x - width / 2}
                y={link.mid.y - 10.5}
                width={width}
                height={21}
                rx={10.5}
                fill="#FFFFFF"
                stroke={C.coralDeep}
                strokeOpacity="0.35"
              />
              <text
                x={link.mid.x}
                y={link.mid.y + 3.8}
                textAnchor="middle"
                fontSize="10.5"
                fontWeight="600"
                fill={C.coralDeep}
                fontFamily="Poppins, Arial, sans-serif"
              >
                {text}
              </text>
            </motion.g>
          </g>
        );
      })}
      {node('patient', User)}
      {node('heather', null)}
      {node('clinic', Hospital)}
      {node('team', Stethoscope)}
    </svg>
  );
}

function Stage({ step, animated }: { step: JourneyStep; animated: boolean }) {
  const style = CHANNEL_STYLE[step.channel];
  const Icon = style.icon;
  return (
    <div
      aria-hidden="true"
      className="hidden h-full flex-col justify-center rounded-[28px] border p-5 lg:flex"
      style={{
        borderColor: C.line,
        background: `linear-gradient(165deg, #FFFFFF 0%, ${C.skyWash}40 60%, ${C.peach}45 100%)`,
      }}
    >
      <StageDiagram step={step} animated={animated} />
      <div className="relative mt-4 h-[188px]">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={step.id}
            initial={animated ? { opacity: 0, y: 10 } : false}
            animate={{ opacity: 1, y: 0 }}
            exit={animated ? { opacity: 0, y: -6 } : undefined}
            transition={{ duration: animated ? 0.32 : 0, ease: EASE }}
            className="absolute inset-0 flex flex-col"
          >
            <div className="mb-3 flex items-center gap-2">
              <span
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold"
                style={{ background: style.bg, color: style.fg }}
              >
                <Icon size={13} strokeWidth={2} />
                {step.channelLabel}
              </span>
              <span className="text-[12px] font-medium" style={{ color: C.grayFaint }}>
                {step.day} · {step.route}
              </span>
            </div>
            <div className="flex flex-col gap-2.5">
              {step.lines.map((line) => (
                <div key={line.text} className="rounded-2xl border bg-white px-4 py-3" style={{ borderColor: C.line }}>
                  <p
                    className="mb-0.5 text-[11px] font-semibold uppercase tracking-[0.1em]"
                    style={{ color: line.who === 'heather' ? C.coralDeep : C.skyDeep }}
                  >
                    {ACTOR_LABEL[line.who]}
                  </p>
                  <p className="text-[14px] leading-[1.45]" style={{ color: C.ink }}>
                    {line.text}
                  </p>
                </div>
              ))}
            </div>
            <div className="pt-3.5">
              <ResultChip text={step.result} visible animated={false} />
            </div>
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}

/* ───────────────────────────────── full week ───────────────────────────────── */

function FullWeek() {
  const week = usePatientWeek(JOURNEY.length, 2600, 3600);
  const { animated, revealed } = week;

  return (
    <div
      ref={week.rootRef}
      role="group"
      aria-label="One patient's week after the ER, step by step. Use the arrow keys to move between steps."
      tabIndex={0}
      onKeyDown={week.onKeyDown}
      className="rounded-[32px] border bg-white p-4 outline-none focus-visible:ring-2 focus-visible:ring-[#4E7BA6] sm:p-5 lg:px-8 lg:py-6 landing-paper-shadow"
      style={{ borderColor: C.line }}
    >
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4 px-1 sm:mb-5">
        <div>
          <h3 className="text-[22px] font-semibold leading-[1.15] tracking-[-0.02em] sm:text-[28px]" style={{ color: C.ink }}>
            One patient. Seven days. One closed loop.
          </h3>
          <p className="mt-1.5 text-[12px]" style={{ color: C.grayFaint }}>
            Illustrative example. Fictional patient.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="mr-1 text-[12px] font-medium tabular-nums" style={{ color: C.grayFaint }}>
            {week.shown + 1} / {JOURNEY.length}
          </span>
          <ControlButton label="Previous step" onClick={() => week.goTo(week.shown - 1)}>
            <ChevronLeft size={17} aria-hidden="true" />
          </ControlButton>
          {animated && (
            <ControlButton label={week.playing ? 'Pause' : 'Play'} onClick={week.togglePlaying}>
              {week.playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
            </ControlButton>
          )}
          <ControlButton label="Next step" onClick={() => week.goTo(week.shown + 1)}>
            <ChevronRight size={17} aria-hidden="true" />
          </ControlButton>
        </div>
      </div>

      <div className="grid items-stretch gap-5 lg:grid-cols-[1.25fr_.75fr] lg:gap-8">
        <ol className="relative flex flex-col gap-1">
          {JOURNEY.map((item, index) => {
            const style = CHANNEL_STYLE[item.channel];
            const Icon = style.icon;
            const isRevealed = revealed(index);
            const isActive = index === week.shown && (animated ? week.step >= 0 : true);
            return (
              <motion.li
                key={item.id}
                initial={false}
                animate={{ opacity: isRevealed ? 1 : 0.26 }}
                transition={{ duration: animated ? 0.5 : 0, ease: EASE }}
                className="relative"
              >
                {index < JOURNEY.length - 1 && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-[-8px] left-[31px] top-[46px] w-[2px] rounded-full transition-colors duration-500"
                    style={{ background: revealed(index + 1) ? C.sky : 'rgba(17,17,17,.08)' }}
                  />
                )}
                <button
                  type="button"
                  onClick={() => week.goTo(index)}
                  aria-current={isActive ? 'step' : undefined}
                  className="relative grid w-full grid-cols-[40px_1fr] items-start gap-3.5 rounded-2xl px-3 py-2 text-left transition-[background-color,box-shadow] duration-300 hover:bg-[#F7FAFD] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#4E7BA6] sm:grid-cols-[40px_1fr_auto]"
                  style={{
                    background: isActive ? '#F5FAFF' : undefined,
                    boxShadow: isActive ? `inset 0 0 0 1.5px ${C.sky}` : 'inset 0 0 0 1.5px transparent',
                  }}
                >
                  <span
                    className="relative z-10 flex h-10 w-10 items-center justify-center rounded-full"
                    style={{ background: style.bg, color: style.fg }}
                  >
                    <Icon size={18} strokeWidth={2} aria-hidden="true" />
                  </span>
                  <span className="min-w-0">
                    <span className="mb-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-[11px] font-semibold uppercase tracking-[0.12em]" style={{ color: C.grayFaint }}>
                        {item.day}
                      </span>
                      <span
                        className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                        style={{ background: style.bg, color: style.fg }}
                      >
                        {item.channelLabel}
                      </span>
                      <span className="text-[11.5px] font-medium" style={{ color: C.gray }}>
                        {item.route}
                      </span>
                    </span>
                    <span className="block text-[15px] font-semibold leading-[1.35]" style={{ color: C.ink }}>
                      {item.title}
                    </span>
                    <span className="mt-0.5 block text-[13.5px] leading-[1.5]" style={{ color: C.gray }}>
                      {item.detail}
                    </span>
                    <span className="mt-2 block sm:hidden">
                      <ResultChip text={item.result} visible={isRevealed} animated={animated} />
                    </span>
                  </span>
                  <span className="hidden self-center sm:block">
                    <ResultChip text={item.result} visible={isRevealed} animated={animated} />
                  </span>
                </button>
              </motion.li>
            );
          })}
        </ol>
        <Stage step={JOURNEY[week.shown]} animated={animated} />
      </div>
      <span className="sr-only" aria-live="polite">
        {week.announce}
      </span>
    </div>
  );
}

/* ─────────────────────────────── hero short cut ─────────────────────────────── */

const SHORT_CUT = JOURNEY.filter((item) => item.inShortCut);

function ShortCut() {
  const week = usePatientWeek(SHORT_CUT.length, 2400, 3800);
  const { animated, revealed } = week;
  const current = SHORT_CUT[week.shown];
  const currentStyle = CHANNEL_STYLE[current.channel];
  const CurrentIcon = currentStyle.icon;

  return (
    <div
      ref={week.rootRef}
      role="group"
      aria-label="A short example of Heather following one patient after the ER. Use the arrow keys to move between steps."
      tabIndex={0}
      onKeyDown={week.onKeyDown}
      className="pointer-events-none absolute inset-0 rounded-[28px] outline-none focus-visible:ring-2 focus-visible:ring-[#4E7BA6]"
    >
      {/* box 1: what Heather is doing now */}
      <div
        className="pointer-events-auto absolute left-0 top-0 w-[224px] rounded-[20px] border bg-white p-4 landing-paper-shadow-lg xl:-left-5 xl:w-[236px]"
        style={{ borderColor: C.line }}
      >
        <div className="flex items-center justify-between gap-2 border-b pb-3" style={{ borderColor: C.line }}>
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-[14px] font-semibold"
              style={{ background: C.coral, color: C.ink }}
              aria-hidden="true"
            >
              H
            </span>
            <div className="leading-tight">
              <p className="text-[13px] font-semibold" style={{ color: C.ink }}>
                Heather
              </p>
              <p className="text-[10.5px]" style={{ color: C.gray }}>
                {HEATHER_ROLE}
              </p>
            </div>
          </div>
          {animated && (
            <button
              type="button"
              aria-label={week.playing ? 'Pause' : 'Play'}
              title={week.playing ? 'Pause' : 'Play'}
              onClick={week.togglePlaying}
              className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border transition-colors hover:bg-[#F7F7F8] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#4E7BA6]"
              style={{ borderColor: C.line, color: C.ink }}
            >
              {week.playing ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
            </button>
          )}
        </div>
        <div className="relative mt-3 h-[92px]" aria-hidden="true">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={current.id}
              initial={animated ? { opacity: 0, y: 8 } : false}
              animate={{ opacity: 1, y: 0 }}
              exit={animated ? { opacity: 0, y: -6 } : undefined}
              transition={{ duration: animated ? 0.3 : 0, ease: EASE }}
              className="absolute inset-0"
            >
              <span
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold"
                style={{ background: currentStyle.bg, color: currentStyle.fg }}
              >
                <CurrentIcon size={12} strokeWidth={2.2} />
                {current.day} · {current.channelLabel}
              </span>
              <p className="mt-2.5 text-[14px] font-semibold leading-[1.35]" style={{ color: C.ink }}>
                {current.now}
              </p>
            </motion.div>
          </AnimatePresence>
        </div>
      </div>

      {/* box 2: what got done */}
      <div
        className="pointer-events-auto absolute bottom-0 right-0 w-[248px] rounded-[20px] border bg-white p-4 landing-paper-shadow-lg xl:-right-5 xl:w-[262px]"
        style={{ borderColor: C.line }}
      >
        <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em]" style={{ color: C.grayFaint }}>
          One patient, one week
        </p>
        <ol className="flex flex-col">
          {SHORT_CUT.map((item, index) => {
            const isRevealed = revealed(index);
            const isActive = animated && index === week.step;
            return (
              <motion.li
                key={item.id}
                initial={false}
                animate={{ opacity: isRevealed ? 1 : 0.3 }}
                transition={{ duration: animated ? 0.45 : 0, ease: EASE }}
              >
                <button
                  type="button"
                  onClick={() => week.goTo(index)}
                  aria-current={isActive ? 'step' : undefined}
                  className="flex w-full items-center gap-2.5 rounded-xl px-1.5 py-[7px] text-left transition-colors hover:bg-[#F7FAFD] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#4E7BA6]"
                >
                  <span
                    className="flex h-[22px] w-[22px] flex-shrink-0 items-center justify-center rounded-full transition-colors duration-300"
                    style={isRevealed ? { background: C.sageBg, color: C.sage } : { background: '#F1F3F5', color: 'transparent' }}
                  >
                    <Check size={12} strokeWidth={2.8} aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 text-[13px] font-semibold leading-tight" style={{ color: C.ink }}>
                    {item.result}
                    <span className="sr-only">. {item.now}</span>
                  </span>
                  <span className="flex-shrink-0 text-[11px] font-medium" style={{ color: C.grayFaint }}>
                    {item.day}
                  </span>
                </button>
              </motion.li>
            );
          })}
        </ol>
        <p className="mt-2 border-t pt-2 text-[10px]" style={{ borderColor: C.line, color: C.grayFaint }}>
          Illustrative example. Fictional patient.
        </p>
      </div>
      <span className="sr-only" aria-live="polite">
        {week.announce}
      </span>
    </div>
  );
}

export default function PatientWeek({ variant = 'full' }: { variant?: 'full' | 'short' }) {
  return variant === 'short' ? <ShortCut /> : <FullWeek />;
}
