/**
 * Shared UI primitives for the Care Team Command Center.
 * All visual styling is driven by the scoped tokens in lib/command-center/tokens.css.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { ChevronRight } from 'lucide-react';
import type { RiskTier } from '../../lib/command-center/riskScoring';
import { TIER_LABEL } from '../../lib/command-center/riskScoring';
import { ZONE_META, type EscalationZone } from '../../lib/command-center/zones';

// Status reads through a pill / avatar tint — never a coloured left stroke.
const TIER_COLOR: Record<RiskTier, { fg: string; bg: string }> = {
  red: { fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)' },
  amber: { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' },
  green: { fg: 'var(--cc-green)', bg: 'var(--cc-green-bg)' },
};

export function tierColor(tier: RiskTier) {
  return TIER_COLOR[tier];
}

/**
 * Triage-zone badge (RED / YELLOW / GREEN) with the same-day/immediate SLA.
 * Uses the shared status tokens so it matches the rest of the dashboard.
 */
export function ZoneBadge({
  zone,
  showSla = true,
  small,
}: {
  zone: EscalationZone;
  showSla?: boolean;
  small?: boolean;
}) {
  const meta = ZONE_META[zone];
  const c = TIER_COLOR[meta.tier];
  return (
    <span
      className="cc-mono inline-flex items-center justify-center gap-1.5 rounded-full font-bold"
      style={{
        color: c.fg,
        background: c.bg,
        fontSize: small ? 12 : 12.5,
        letterSpacing: '0.06em',
        padding: small ? '2px 7px' : '3px 9px',
        textTransform: 'uppercase',
        maxWidth: '100%',
        flexWrap: 'wrap',
      }}
      title={meta.sla}
    >
      <span
        className={zone === 'red' ? 'cc-pulse' : ''}
        style={{ width: 6, height: 6, borderRadius: 99, background: c.fg, display: 'inline-block' }}
      />
      {meta.label}
      {showSla && (
        <span style={{ opacity: 0.72, fontWeight: 600, textTransform: 'none', letterSpacing: 0 }}>
          · {meta.shortSla}
        </span>
      )}
    </span>
  );
}

export function RiskPill({ tier, score, small }: { tier: RiskTier; score?: number; small?: boolean }) {
  const c = TIER_COLOR[tier];
  return (
    <span
      className="cc-mono inline-flex items-center gap-1.5 rounded-full font-bold"
      style={{
        color: c.fg,
        background: c.bg,
        fontSize: small ? 12 : 12.5,
        letterSpacing: '0.06em',
        padding: small ? '2px 8px' : '4px 10px',
        textTransform: 'uppercase',
      }}
    >
      <span
        className={tier === 'red' ? 'cc-pulse' : ''}
        style={{ width: 6, height: 6, borderRadius: 99, background: c.fg, display: 'inline-block' }}
      />
      {TIER_LABEL[tier]}
      {typeof score === 'number' && <span style={{ opacity: 0.7 }}>· {score}</span>}
    </span>
  );
}

export function Avatar({ text, tier, size = 44 }: { text: string; tier?: RiskTier; size?: number }) {
  const c = tier ? TIER_COLOR[tier] : { fg: 'var(--cc-sky-deep)', bg: 'rgba(167,207,242,0.35)' };
  return (
    <div
      className="cc-display flex items-center justify-center font-semibold shrink-0"
      style={{
        width: size,
        height: size,
        borderRadius: 14,
        color: c.fg,
        background: c.bg,
        fontSize: size * 0.4,
        border: `1px solid ${tier ? c.fg + '33' : 'var(--cc-line)'}`,
      }}
    >
      {text}
    </div>
  );
}

export function KpiCard({
  eyebrow,
  value,
  label,
  accent,
  icon,
  onClick,
  delay = 0,
  style,
  className,
}: {
  eyebrow: string;
  value: ReactNode;
  label: string;
  accent: string;
  icon: ReactNode;
  onClick?: () => void;
  delay?: number;
  style?: React.CSSProperties;
  className?: string;
}) {
  return (
    <motion.button
      type="button"
      onClick={onClick}
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay, ease: [0.22, 1, 0.36, 1] }}
      whileHover={{ y: -3 }}
      className={"cc-card group text-left transition-shadow hover:shadow-[var(--cc-shadow-md)]" + (className ? ' ' + className : '')}
      style={{
        cursor: onClick ? 'pointer' : 'default',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        position: 'relative',
        padding: 20,
        boxSizing: 'border-box',
        height: '100%',
        width: '100%',
        ...(style || {}),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
        <span style={{ color: 'var(--cc-ink-faint)', fontSize: 12, fontWeight: 600, letterSpacing: '0.12em', textTransform: 'uppercase' }}>
          {eyebrow}
        </span>

        <div style={{ position: 'relative' }}>
          <span
            aria-hidden
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 34,
              height: 34,
              borderRadius: 9,
              // color-mix so token accents (`var(--cc-…)`) tint too — string-appending an
              // alpha suffix only ever worked for literal hexes.
              background: `color-mix(in srgb, ${accent} 12%, transparent)`,
              color: accent,
            }}
          >
            {icon}
          </span>
        </div>
      </div>

      {/* Top-aligned under the eyebrow so the figures of a tile row share one
          baseline even when a neighbour's label wraps to two lines. */}
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', flex: 1, gap: 8, marginTop: 12 }}>
        <div className="cc-display leading-none" style={{ fontSize: 36, fontWeight: 700, color: accent }}>
          {value}
        </div>
        <div className="kpi-label" style={{ color: 'var(--cc-ink-soft)', fontSize: 14, fontWeight: 500 }}>{label}</div>
      </div>
    </motion.button>
  );
}

export function KpiSkeleton({ style, className }: { style?: React.CSSProperties; className?: string }) {
  return (
    <div className={"cc-card flex flex-col items-start gap-3 p-5" + (className ? ' ' + className : '')} style={{ boxSizing: 'border-box', ...(style || {}) }} aria-hidden>
      <div className="flex w-full items-center justify-between">
        <span className="cc-skel" style={{ width: 68, height: 10, borderRadius: 6 }} />
        <span className="cc-skel" style={{ width: 34, height: 34, borderRadius: 12 }} />
      </div>
      <span className="cc-skel" style={{ width: 53, height: 38, borderRadius: 10 }} />
      <span className="cc-skel" style={{ width: 124, height: 11, borderRadius: 6 }} />
    </div>
  );
}

export function ActionButton({
  children,
  onClick,
  variant = 'ghost',
  disabled,
  full,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: 'primary' | 'danger' | 'ghost';
  disabled?: boolean;
  full?: boolean;
}) {
  const styles: Record<string, React.CSSProperties> = {
    primary: { background: 'var(--cc-slate)', color: '#fff', border: '1px solid var(--cc-slate)' },
    danger: { background: 'var(--cc-red)', color: '#fff', border: '1px solid var(--cc-red)' },
    ghost: { background: 'var(--cc-card)', color: 'var(--cc-ink)', border: '1px solid var(--cc-line-strong)' },
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all hover:-translate-y-0.5 hover:shadow-[var(--cc-shadow-md)] active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50"
      style={{ ...styles[variant], width: full ? '100%' : undefined }}
    >
      {children}
    </button>
  );
}

/**
 * CardHeader — the single header row every command-center card shares: a 16px
 * accent icon, a 16/600 Poppins title that truncates, an optional count, an
 * optional right-aligned action, and an optional collapse chevron. Extracted so
 * the profile cards (Call schedule, Appointments, Care loop) and the inline
 * Panels read as one system instead of each hand-rolling a slightly different
 * header. Mirrors the canonical `Panel` header exactly.
 *
 * Icon accent convention: use `--cc-sky-deep` for the scheduling/appointment
 * family; Coral stays reserved for the logo and high-status accents (CLAUDE.md).
 */
export function CardHeader({
  icon,
  title,
  count,
  action,
  collapsible,
  open = true,
  onToggle,
  className,
}: {
  icon: ReactNode;
  title: string;
  count?: ReactNode;
  action?: ReactNode;
  collapsible?: boolean;
  open?: boolean;
  onToggle?: () => void;
  className?: string;
}) {
  const interactive = Boolean(collapsible && onToggle);
  return (
    <div
      className={`flex flex-wrap items-center gap-x-2 gap-y-2${className ? ` ${className}` : ''}`}
      style={interactive ? { cursor: 'pointer', userSelect: 'none' } : undefined}
      onClick={interactive ? onToggle : undefined}
      role={interactive ? 'button' : undefined}
      aria-expanded={collapsible ? open : undefined}
    >
      {icon}
      <h3 className="cc-display min-w-0 flex-1 truncate" style={{ fontSize: 16, fontWeight: 600, margin: 0 }}>
        {title}
      </h3>
      {count != null && (
        <span className="cc-mono shrink-0" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
          {count}
        </span>
      )}
      {action && (
        <span className="shrink-0" onClick={interactive ? (e) => e.stopPropagation() : undefined}>
          {action}
        </span>
      )}
      {collapsible && (
        <ChevronRight
          size={16}
          style={{
            color: 'var(--cc-ink-faint)',
            transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
            transition: 'transform 0.2s ease',
            flexShrink: 0,
          }}
        />
      )}
    </div>
  );
}

/**
 * PageShell + PageHeader — the one frame every authenticated page shares: the
 * container that clears the wave band and lines up with the nav, then an
 * eyebrow (with the brand tick), the title, an optional sub-line and
 * right-aligned actions. Pages used to hand-roll this, which is why titles sat
 * at different heights and widths from page to page.
 */
export function PageShell({
  children,
  narrow,
  centered,
  className,
}: {
  children: ReactNode;
  narrow?: boolean;
  /** With `narrow`: centre the capped column instead of keeping the nav's left edge. */
  centered?: boolean;
  className?: string;
}) {
  return (
    <div
      className={`cc-page${narrow ? ' cc-page--narrow' : ''}${centered ? ' cc-page--centered' : ''}${
        className ? ` ${className}` : ''
      }`}
    >
      {children}
    </div>
  );
}

export function PageHeader({
  eyebrow,
  title,
  sub,
  actions,
  center = false,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
  /** Centre the eyebrow + title (and sub) instead of the default left layout. */
  center?: boolean;
}) {
  return (
    <motion.header
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="cc-page-header"
      style={center ? { justifyContent: 'center', textAlign: 'center' } : undefined}
    >
      <div className={center ? 'flex min-w-0 flex-col items-center' : 'min-w-0'}>
        {eyebrow && (
          <div className={`cc-eyebrow flex items-center gap-2${center ? ' justify-center' : ''}`}>
            <span
              aria-hidden
              style={{ width: 18, height: 4, borderRadius: 99, background: 'var(--cc-brand-grad)', display: 'inline-block' }}
            />
            {eyebrow}
          </div>
        )}
        <h1 className="cc-display">{title}</h1>
        {sub && <p className="cc-page-sub">{sub}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </motion.header>
  );
}

export function SectionTitle({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h2 className="cc-display" style={{ fontSize: 22, fontWeight: 600, margin: 0 }}>
        {children}
      </h2>
      {sub != null && (
        <div style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>{sub}</div>
      )}
    </div>
  );
}

/**
 * BrandWaves — the layered wave motif used across the app's landing and chat
 * pages (coral → lavender → sky), anchored to the top of the page so the
 * Clinician Dashboard reads as part of the same product surface.
 */
export function BrandWaves() {
  return (
    <div
      className="pointer-events-none overflow-hidden"
      aria-hidden
      style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 88, zIndex: 0 }}
    >
      <svg viewBox="0 0 1536 90" fill="none" preserveAspectRatio="none" className="h-full w-full">
        <defs>
          <linearGradient id="cc-w0" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#F27F68" stopOpacity=".50" />
            <stop offset="50%" stopColor="#BBBAD9" stopOpacity=".42" />
            <stop offset="100%" stopColor="#A7CFF2" stopOpacity=".40" />
          </linearGradient>
          <linearGradient id="cc-w1" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#F27F68" stopOpacity=".34" />
            <stop offset="55%" stopColor="#BBBAD9" stopOpacity=".28" />
            <stop offset="100%" stopColor="#A7CFF2" stopOpacity=".24" />
          </linearGradient>
          <linearGradient id="cc-w2" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#F27F68" stopOpacity=".20" />
            <stop offset="60%" stopColor="#BBBAD9" stopOpacity=".15" />
            <stop offset="100%" stopColor="#A7CFF2" stopOpacity=".12" />
          </linearGradient>
        </defs>
        <path d="M0 0H1536V16C1420 24,1280 12,1060 22C840 30,680 18,480 26C280 33,140 20,0 28Z" fill="url(#cc-w0)" />
        <path d="M0 0H1536V30C1500 40,1350 28,1200 36C960 46,720 32,480 42C240 50,100 38,0 44Z" fill="url(#cc-w1)" />
        <path d="M0 0H1536V48C1440 58,1250 46,1036 55C800 64,550 50,360 58C180 65,80 54,0 62Z" fill="url(#cc-w2)" />
      </svg>
    </div>
  );
}

/** Page-level loader by default; `inline` drops the vertical padding for use inside a row or button. */
export function Spinner({ inline, size }: { inline?: boolean; size?: number } = {}) {
  const d = size ?? (inline ? 16 : 28);
  const ring = (
    <span
      className="inline-block animate-spin rounded-full"
      style={{
        width: d,
        height: d,
        border: `${d >= 24 ? 3 : 2}px solid var(--cc-line, #e5e7eb)`,
        borderTopColor: 'var(--cc-sky-deep, #4E7BA6)',
      }}
    />
  );
  if (inline) return ring;
  return (
    <div className="flex items-center justify-center py-16" role="status" aria-label="Loading">
      {ring}
    </div>
  );
}

/* ────────────────────────────────────────────────────────────────────────────
 * Pilot study primitives (P0-7 / P0-8 / P2 design pass)
 * ──────────────────────────────────────────────────────────────────────────── */

/** Study priority policy mirror (P1 15m / P2 1h / P3 12h) — display only. */
const PRIORITY_META: Record<
  'emergency' | 'urgent' | 'moderate',
  { priority: 1 | 2 | 3; slaMinutes: number; tier: RiskTier }
> = {
  emergency: { priority: 1, slaMinutes: 15, tier: 'red' },
  urgent: { priority: 2, slaMinutes: 60, tier: 'amber' },
  moderate: { priority: 3, slaMinutes: 720, tier: 'green' },
};

function formatRemaining(ms: number): string {
  const abs = Math.abs(ms);
  const minutes = Math.floor(abs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/**
 * SLA countdown pill (pilot P0-7). Shows the escalation's study priority
 * (P1/P2/P3) and live time remaining to the clinician-response deadline —
 * or how far overdue it is. Stops counting once acknowledged and shows the
 * response time instead. Warm status pill, never a colored left stroke.
 */
export function SlaCountdownPill({
  level,
  createdAt,
  acknowledgedAt,
  small,
}: {
  level: 'emergency' | 'urgent' | 'moderate';
  createdAt: string;
  acknowledgedAt?: string | null;
  small?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (acknowledgedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [acknowledgedAt]);

  const meta = PRIORITY_META[level] ?? PRIORITY_META.emergency;
  const deadline = new Date(createdAt).getTime() + meta.slaMinutes * 60_000;

  let text: string;
  let colors = TIER_COLOR[meta.tier];
  let pulse = false;

  if (acknowledgedAt) {
    const responseMs = new Date(acknowledgedAt).getTime() - new Date(createdAt).getTime();
    const withinSla = responseMs <= meta.slaMinutes * 60_000;
    text = `ack in ${formatRemaining(responseMs)}`;
    colors = withinSla ? TIER_COLOR.green : TIER_COLOR.amber;
  } else {
    const remaining = deadline - now;
    if (remaining <= 0) {
      text = `overdue ${formatRemaining(remaining)}`;
      colors = TIER_COLOR.red;
      pulse = true;
    } else {
      text = `${formatRemaining(remaining)} left`;
      pulse = meta.priority === 1;
    }
  }

  return (
    <span
      className="cc-mono inline-flex items-center gap-1.5 rounded-full font-bold"
      style={{
        color: colors.fg,
        background: colors.bg,
        fontSize: small ? 12 : 12.5,
        letterSpacing: '0.06em',
        padding: small ? '2px 7px' : '3px 9px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
      title={`Study priority P${meta.priority}: clinician response within ${
        meta.slaMinutes >= 60 ? `${meta.slaMinutes / 60} hr` : `${meta.slaMinutes} min`
      }`}
    >
      <span
        className={pulse ? 'cc-pulse' : ''}
        style={{ width: 6, height: 6, borderRadius: 99, background: colors.fg, display: 'inline-block' }}
      />
      P{meta.priority}
      <span style={{ opacity: 0.75, fontWeight: 600, textTransform: 'none', letterSpacing: 0 }}>
        · {text}
      </span>
    </span>
  );
}

/** After-hours tag (pilot P0-8): quiet sky-toned marker for next-business-day items. */
export function AfterHoursTag({ small }: { small?: boolean }) {
  return (
    <span
      className="cc-mono inline-flex items-center rounded-full font-bold"
      style={{
        color: 'var(--cc-sky-deep, #4E7BA6)',
        background: 'var(--cc-sky-bg, #EAF3FB)',
        fontSize: small ? 12 : 12.5,
        letterSpacing: '0.06em',
        padding: small ? '2px 7px' : '3px 9px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
      title="Created outside coverage hours, queued for next-business-day review (P1 still pages immediately)"
    >
      After hours
    </span>
  );
}

/**
 * Page-failure banner (pilot P0-7). A failed on-call page is a silent safety
 * hole — this makes it unmissable and tells the reviewer exactly what to do.
 * Deepened Coral on peach wash; no traffic-light red.
 */
export function PageFailureBanner({
  notificationStatus,
  repaged,
}: {
  notificationStatus?: 'pending' | 'sent' | 'failed' | 'skipped';
  repaged?: boolean;
}) {
  if (notificationStatus !== 'failed') return null;
  return (
    <div
      role="alert"
      className="flex items-start gap-2.5 rounded-xl px-3.5 py-2.5"
      style={{
        background: 'var(--cc-red-bg)',
        border: '1px solid var(--cc-red)',
        color: 'var(--cc-red)',
      }}
    >
      <span className="cc-pulse mt-1 inline-block" style={{ width: 8, height: 8, borderRadius: 99, background: 'var(--cc-red)' }} />
      <div style={{ fontSize: 14, lineHeight: 1.45 }}>
        <div className="font-bold" style={{ letterSpacing: '0.02em' }}>
          Page NOT delivered: nobody was notified by SMS
        </div>
        <div style={{ opacity: 0.9 }}>
          {repaged
            ? 'Automatic re-page also failed. Call the on-call clinician directly now.'
            : 'Call the on-call clinician directly now. The SLA sweep will retry automatically.'}
        </div>
      </div>
    </div>
  );
}

/**
 * ED pilot program (2026-10-16): nobody was paged ON PURPOSE for an ED alert.
 * Not a failure: after the ED active hours the alert waits here for the
 * morning, and with no ED on-call list it is dashboard-only. Sand tone (Watch),
 * not the coral failure banner.
 */
export function pageSkippedText(skipReason?: string | null): string {
  return skipReason === 'outside_hours'
    ? 'After hours: review in the morning'
    : 'Not paged: no ED on-call list is set. Review it here.';
}

export function PageSkippedNote({
  notificationStatus,
  skipReason,
}: {
  notificationStatus?: 'pending' | 'sent' | 'failed' | 'skipped';
  skipReason?: string | null;
}) {
  if (notificationStatus !== 'skipped') return null;
  return (
    <div
      role="status"
      className="flex items-start gap-2.5 rounded-xl px-3.5 py-2.5"
      style={{ background: '#F8EADB', border: '1px solid #E8D2B8', color: '#B57A43' }}
    >
      <span className="mt-1 inline-block" style={{ width: 8, height: 8, borderRadius: 99, background: '#B57A43' }} />
      <div style={{ fontSize: 14, lineHeight: 1.45 }} className="font-semibold">
        {pageSkippedText(skipReason)}
      </div>
    </div>
  );
}
