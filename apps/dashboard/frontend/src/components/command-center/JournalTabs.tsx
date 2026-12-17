/**
 * Journal section tabs for the patient profile — three circular A/B/C buttons
 * that sit apart from the page, down the left edge (a horizontal row on phones).
 * Selecting one flips the page. A small arrow collapses the circles out of the
 * way and reveals them again. Brand palette only (Sky / Coral / Lavender),
 * Poppins.
 */
import { useState } from 'react';
import { motion } from 'framer-motion';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export type JournalTabId = 'A' | 'B' | 'C';

interface TabDef {
  id: JournalTabId;
  label: string;
  /** Pale resting tint and the deepened active fill. */
  tint: string;
  fill: string;
}

const TABS: TabDef[] = [
  { id: 'A', label: 'Main', tint: 'rgba(167,207,242,0.30)', fill: '#4E7BA6' },
  { id: 'B', label: 'Patient Activity', tint: 'rgba(253,182,170,0.34)', fill: '#D2553F' },
  { id: 'C', label: 'Logs', tint: 'rgba(187,186,217,0.36)', fill: '#6E6CA8' },
];

export default function JournalTabs({
  active,
  onChange,
}: {
  active: JournalTabId;
  onChange: (id: JournalTabId) => void;
}) {
  // Collapsed by default: the profile opens with just the arrow, and the A/B/C
  // circles are revealed on click.
  const [collapsed, setCollapsed] = useState(true);
  // True only while the open/close animation is in flight. The group is clipped
  // (overflow hidden) during that window so nothing spills as it slides; at
  // rest it goes visible again so the active circle's scale/shadow aren't cut.
  const [animating, setAnimating] = useState(false);

  const toggleLabel = collapsed ? 'Show sections' : 'Hide sections';

  return (
    // Below sm the row may wrap: the open circles plus the labelled toggle are
    // wider than a phone, so the toggle drops under the circles instead of
    // running off the page. From sm up it never wraps (as before).
    <div
      className="flex shrink-0 flex-row flex-wrap items-center gap-3 sm:flex-nowrap lg:gap-4"
      style={{ fontFamily: 'Poppins, Arial, sans-serif' }}
    >
      {/* The circles group. The arrow is always the flex item to its RIGHT (the
          row stays flex-row at every breakpoint — only the circles inside stack
          into a column on lg), so collapsing this group's WIDTH alone reclaims
          exactly the space the arrow slides into, in both the phone row and the
          desktop column.

          Why width only, and why persistent:
          - One axis, so the fixed-size circles never squish (collapsing both
            width and height did). The cross axis stays `auto`.
          - The element is never unmounted, so there is no AnimatePresence exit
            pass to flicker, and no `layout` on the arrow to fight — the arrow
            just reflows frame-by-frame as this box's real width changes.
          - `shrink-0` on the children keeps them full-size while the box is
            mid-collapse; overflow-hidden wipes them cleanly instead of the old
            overflow-visible overlap. */}
      <motion.div
        role="tablist"
        aria-label="Patient record sections"
        aria-orientation="vertical"
        initial={false}
        animate={collapsed ? 'closed' : 'open'}
        variants={{
          open: { width: 'auto', opacity: 1 },
          closed: { width: 0, opacity: 0 },
        }}
        transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
        onAnimationStart={() => setAnimating(true)}
        onAnimationComplete={() => setAnimating(false)}
        style={{
          overflow: !collapsed && !animating ? 'visible' : 'hidden',
          pointerEvents: collapsed ? 'none' : 'auto',
        }}
        className="flex flex-row justify-center gap-5 lg:flex-col lg:justify-start lg:gap-7"
      >
        {TABS.map((tab, i) => {
          const on = active === tab.id;
          return (
            <motion.div
              key={tab.id}
              className="flex shrink-0 flex-col items-center gap-1.5"
              // Each circle fades/settles in with a small stagger so the reveal
              // reads as intentional rather than a hard cut. Skipped on close.
              initial={false}
              animate={{ opacity: collapsed ? 0 : 1, y: collapsed ? 0 : [6, 0] }}
              transition={{
                duration: 0.26,
                ease: [0.22, 1, 0.36, 1],
                delay: collapsed ? 0 : 0.06 + i * 0.05,
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={on}
                aria-controls={`journal-page-${tab.id}`}
                onClick={() => onChange(tab.id)}
                title={tab.label}
                className={[
                  'flex h-[68px] w-[68px] shrink-0 items-center justify-center rounded-full text-2xl font-extrabold transition-all duration-200',
                  on
                    ? 'scale-105 text-white shadow-[var(--cc-shadow-md)]'
                    : 'hover:scale-105 hover:opacity-100',
                ].join(' ')}
                style={{
                  background: on ? tab.fill : tab.tint,
                  color: on ? '#fff' : 'var(--cc-ink-soft)',
                  boxShadow: on ? undefined : 'inset 0 0 0 1px rgba(0,0,0,0.04)',
                  letterSpacing: '0.01em',
                }}
              >
                {tab.id}
              </button>
              <span
                className="whitespace-nowrap text-[12px] font-semibold uppercase tracking-wide"
                style={{ color: on ? tab.fill : 'var(--cc-ink-faint)' }}
              >
                {tab.label}
              </span>
            </motion.div>
          );
        })}
      </motion.div>

      {/* Collapse / reveal — the arrow on the RIGHT of the buttons. It carries
          no animation of its own: as the group beside it changes width the flex
          row reflows it into place smoothly. */}
      {/* Below sm the label shows next to the chevron (a pill), because a bare
          round arrow under the profile card read as an unlabelled control. The
          profile renders at zoom 0.8, so the pill is 56 CSS px tall (44.8 px on
          screen). From sm up it is the round icon button it always was. */}
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        aria-label={toggleLabel}
        aria-expanded={!collapsed}
        title={toggleLabel}
        className="flex h-14 shrink-0 items-center justify-center gap-1.5 rounded-full px-4 transition-colors hover:bg-[rgba(167,207,242,0.22)] sm:h-12 sm:w-12 sm:gap-0 sm:px-0"
        style={{ color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line)' }}
      >
        {collapsed ? (
          <>
            <span aria-hidden="true" className="whitespace-nowrap text-[14px] font-semibold sm:hidden">
              {toggleLabel}
            </span>
            <ChevronRight size={26} className="h-5 w-5 sm:h-[26px] sm:w-[26px]" />
          </>
        ) : (
          <>
            <ChevronLeft size={26} className="h-5 w-5 sm:h-[26px] sm:w-[26px]" />
            <span aria-hidden="true" className="whitespace-nowrap text-[14px] font-semibold sm:hidden">
              {toggleLabel}
            </span>
          </>
        )}
      </button>
    </div>
  );
}
