import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { motion, useScroll, useTransform } from 'framer-motion';
import { C, FONT_MONO, FONT_SERIF, scrollToId } from './theme';
import { CTA_LABEL } from './content';
import { useMotionReady } from './scroll';

export function IconArrow({ className }: { className?: string }) {
  return (
    <svg className={className} width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5 12h14M12 5l7 7-7 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Reveal-on-scroll. The prerenderer ships these visible (see scripts/prerender.mjs). */
export function Reveal({
  children,
  className = '',
  delay = 0,
  style,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
  style?: CSSProperties;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.12, rootMargin: '0px 0px -6% 0px' }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={`landing-reveal ${visible ? 'is-visible' : ''} ${className}`}
      style={{ transitionDelay: delay ? `${delay}ms` : undefined, ...style }}
    >
      {children}
    </div>
  );
}

/** Small label above a headline. */
export function Eyebrow({ children, onDark = false }: { children: ReactNode; onDark?: boolean }) {
  return (
    <p
      className="mb-5 flex items-center gap-2.5 text-[12px] font-medium uppercase tracking-[0.14em]"
      style={{ color: onDark ? 'rgba(255,255,255,.72)' : C.gray, fontFamily: FONT_MONO }}
    >
      <span className="inline-block h-2 w-2 rounded-[2px]" style={{ background: C.coral }} aria-hidden="true" />
      {children}
    </p>
  );
}

export function H2({ children, onDark = false, className = '' }: { children: ReactNode; onDark?: boolean; className?: string }) {
  return (
    <h2
      className={`text-[27px] font-normal leading-[1.2] tracking-[-0.035em] sm:text-[34px] lg:text-[42px] ${className}`}
      style={{ color: onDark ? '#FFFFFF' : C.ink, fontFamily: FONT_MONO }}
    >
      {children}
    </h2>
  );
}

export function Lead({ children, onDark = false, className = '' }: { children: ReactNode; onDark?: boolean; className?: string }) {
  return (
    <p
      className={`text-[19px] leading-[1.5] md:text-[22px] ${className}`}
      style={{ color: onDark ? 'rgba(255,255,255,.82)' : C.gray, fontFamily: FONT_SERIF }}
    >
      {children}
    </p>
  );
}

/** The quiet source or assumption line under a number. */
export function SourceNote({ children, onDark = false, className = '' }: { children: ReactNode; onDark?: boolean; className?: string }) {
  return (
    <p
      className={`text-[12px] leading-[1.6] ${className}`}
      style={{ color: onDark ? 'rgba(255,255,255,.62)' : C.grayFaint }}
    >
      {children}
    </p>
  );
}

/** The one call to action. It always scrolls to the form. */
export function CtaButton({ className = '', size = 'lg' }: { className?: string; size?: 'sm' | 'lg' }) {
  const sizing = size === 'lg' ? 'px-7 py-4 text-[15px]' : 'px-5 py-2.5 text-[13px]';
  return (
    <button
      type="button"
      onClick={() => scrollToId('demo')}
      className={`group inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-semibold transition-transform duration-300 hover:scale-[1.02] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#111111] ${sizing} ${className}`}
      style={{ background: C.coral, color: C.ink }}
    >
      {CTA_LABEL}
      {size === 'lg' && <IconArrow className="transition-transform group-hover:translate-x-0.5" />}
    </button>
  );
}

export function Container({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`mx-auto w-full max-w-[1180px] px-5 md:px-8 ${className}`}>{children}</div>;
}

/**
 * The brand wave motif: layered waves flowing Coral to Lavender to Sky. Eight layers stack
 * from the top edge down, every one sweeping the same way (the same gentle S-curve, each a
 * little lower and a little more relaxed than the last), so the color steps down gradually.
 * The band fades out at the bottom, so the last wave dissolves into the page.
 */
const WAVE_LAYERS = 8;
/** Offsets of the curve's control points, right to left: one shape for every layer. */
const WAVE_SHAPE = [3, 8, 12, 13, 11, 7, 3, 0, -2];

function waveLayer(index: number): string {
  const y = 12 + index * 9; // where this layer's edge sits (in a 1536 x 112 box)
  const ease = 1 - index * 0.06; // deeper layers flatten slightly
  const o = WAVE_SHAPE.map((v, i) => Math.round((v * ease + index * 0.5 * (i % 3 === 0 ? 1 : 0)) * 10) / 10);
  return `M0 0H1536V${y}C1420 ${y + o[0]},1280 ${y + o[1]},1060 ${y + o[2]}C840 ${y + o[3]},680 ${y + o[4]},480 ${y + o[5]}C280 ${y + o[6]},140 ${y + o[7]},0 ${y + o[8]}Z`;
}

export function BrandWavesTop() {
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 h-[184px] overflow-hidden"
      aria-hidden="true"
      style={{
        WebkitMaskImage: 'linear-gradient(to bottom, #000 0%, #000 22%, transparent 80%)',
        maskImage: 'linear-gradient(to bottom, #000 0%, #000 22%, transparent 80%)',
      }}
    >
      <svg viewBox="0 0 1536 112" fill="none" preserveAspectRatio="none" className="h-full w-full">
        <defs>
          <linearGradient id="lp-wave" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={C.coral} stopOpacity=".7" />
            <stop offset="50%" stopColor={C.lavender} stopOpacity=".62" />
            <stop offset="100%" stopColor={C.sky} stopOpacity=".68" />
          </linearGradient>
        </defs>
        {Array.from({ length: WAVE_LAYERS }, (_, i) => (
          <path key={i} d={waveLayer(i)} fill="url(#lp-wave)" opacity=".3" />
        ))}
      </svg>
    </div>
  );
}

/** Slides in from the left or right the first time it scrolls into view. */
export function SlideIn({
  children,
  from = 'left',
  delay = 0,
  className = '',
  style,
}: {
  children: ReactNode;
  from?: 'left' | 'right' | 'below';
  delay?: number;
  className?: string;
  style?: CSSProperties;
}) {
  const ready = useMotionReady();
  if (!ready) {
    return (
      <div className={className} style={style}>
        {children}
      </div>
    );
  }
  const offset = from === 'left' ? { x: -72, y: 0 } : from === 'right' ? { x: 72, y: 0 } : { x: 0, y: 48 };
  return (
    <motion.div
      className={className}
      style={style}
      initial={{ opacity: 0, ...offset }}
      whileInView={{ opacity: 1, x: 0, y: 0 }}
      viewport={{ once: true, amount: 0.2 }}
      transition={{ duration: 0.85, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

/** Grows from slightly small to full size as it scrolls up the screen. */
export function ScrollGrow({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const ready = useMotionReady();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'start 0.35'] });
  const scale = useTransform(scrollYProgress, [0, 1], [0.86, 1]);
  const y = useTransform(scrollYProgress, [0, 1], [70, 0]);
  const opacity = useTransform(scrollYProgress, [0, 0.6], [0.4, 1]);
  return (
    <motion.div ref={ref} className={className} style={ready ? { scale, y, opacity, transformOrigin: '50% 0%' } : undefined}>
      {children}
    </motion.div>
  );
}
