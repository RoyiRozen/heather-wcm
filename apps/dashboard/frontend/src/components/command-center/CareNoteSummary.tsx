/**
 * CareNoteSummary — renders Heather's full clinical follow-up note as a
 * scannable, sectioned summary instead of a wall of text.
 *
 * Parses the labeled sections produced by the care-documentation generator
 * ("Clinical Status / Assessment:", "Medications…", "Risk Stratification:",
 * "Plan / Follow-Up:" …). Red flags surface FIRST in a highlighted callout,
 * then Status, Medications, Follow-ups and Plan as compact sections; the
 * administrative remainder collapses behind a "Full note" toggle.
 *
 * Degrades gracefully: if the text doesn't match the note pattern we fall
 * back to the plain paragraph rendering used today.
 */
import { useState } from 'react';
import {
  AlertTriangle,
  CalendarCheck,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Pill,
  Stethoscope,
} from 'lucide-react';

type BlockType = 'p' | 'li';

interface NoteBlock {
  type: BlockType;
  text: string;
}

interface NoteSection {
  key: string;
  title: string;
  blocks: NoteBlock[];
}

export interface ParsedCareNote {
  /** Top-of-note "Key: value" header fields (Contact Type, MRN, …). */
  meta: { label: string; value: string }[];
  /** Lines that should be surfaced first as red flags / escalations. */
  redFlags: string[];
  /** Primary sections shown expanded, in display order. */
  primary: NoteSection[];
  /** Everything else, collapsed behind the "Full note" toggle. */
  secondary: NoteSection[];
}

const SECTION_DEFS: { re: RegExp; key: string; title: string }[] = [
  { re: /^status$|^clinical status/i, key: 'status', title: 'Status' },
  { re: /^meds$|^medications?\b/i, key: 'meds', title: 'Medications' },
  { re: /^follow-?ups$|^care coordination|^appointments?\b|^follow-?up appointments?/i, key: 'followups', title: 'Follow-ups' },
  { re: /^plan(\s*\/\s*follow-?up)?$|^plan \/ follow/i, key: 'plan', title: 'Plan' },
  { re: /^red flags?( & escalations?)?\b|^risk stratification|^symptoms? to watch|^warning signs?/i, key: 'risk', title: 'Red flags & escalations' },
  { re: /^reason for outreach/i, key: 'reason', title: 'Reason for outreach' },
  { re: /^contact summary/i, key: 'contact', title: 'Contact summary' },
  { re: /^self-?management|^education provided/i, key: 'education', title: 'Education provided' },
  { re: /^patient understanding/i, key: 'understanding', title: 'Patient understanding' },
  { re: /^social determinants|^barriers/i, key: 'barriers', title: 'Barriers & social needs' },
  { re: /^interventions performed/i, key: 'interventions', title: 'Interventions' },
  { re: /^summary$/i, key: 'summary', title: 'Summary' },
  { re: /^time spent/i, key: 'admin', title: 'Documentation' },
  { re: /^electronically signed( by)?$|^signed$/i, key: 'admin', title: 'Documentation' },
];

const PRIMARY_ORDER = ['status', 'meds', 'followups', 'plan'];

const SECTION_ICON: Record<string, React.ReactNode> = {
  status: <Stethoscope size={14} style={{ color: 'var(--cc-sky-deep)' }} />,
  meds: <Pill size={14} style={{ color: 'var(--cc-lavender-deep)' }} />,
  followups: <CalendarCheck size={14} style={{ color: 'var(--cc-green)' }} />,
  plan: <ClipboardList size={14} style={{ color: 'var(--cc-sky-deep)' }} />,
};

const RED_FLAG_LINE = /red[ -]?flag|call 911|escalat|emergency|er evaluation|go to the (er|emergency)|provider notified|provider requested/i;
/** Negative findings we should NOT shout about in the callout. */
const RED_FLAG_NEGATED = /^none\b|no warning-list symptoms|no red[ -]?flags?|denies|no escalations?|not escalated|stable status|no provider requested/i;

function normalize(line: string): string {
  return line.replace(/^[-•*]\s+/, '').trim();
}

/**
 * Parse Heather's care note text into sections. Returns null when the text
 * doesn't look like a structured note (fewer than two recognized sections),
 * so callers can fall back to the existing plain rendering.
 */
export function parseCareNote(text: string): ParsedCareNote | null {
  if (!text || text.length < 120) return null;

  const lines = text.split(/\r?\n/);
  const meta: ParsedCareNote['meta'] = [];
  const sections: NoteSection[] = [];
  let current: NoteSection | null = null;
  let sawRecognizedSection = false;

  const startSection = (key: string, title: string) => {
    const existing = sections.find((s) => s.key === key);
    if (existing) {
      current = existing;
      return;
    }
    current = { key, title, blocks: [] };
    sections.push(current);
  };

  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t === '---') continue;
    if (/^care management follow-?up outreach$/i.test(t)) continue;

    // Bare section header (no trailing colon) — the scannable summary format
    // uses standalone headers like "⚑ RED FLAGS & ESCALATIONS", "STATUS",
    // "MEDS", "FOLLOW-UPS", "PLAN". Strip a leading flag glyph, then match
    // against the known section defs. Checked before the "Key: value" branch
    // so the old colon-style note still parses unchanged.
    if (!t.includes(':')) {
      const bareHead = t.replace(/^[⚑🚩⚑]\s*/u, '').trim();
      const bareDef = SECTION_DEFS.find((d) => d.re.test(bareHead));
      if (bareDef && bareHead.length <= 60) {
        sawRecognizedSection = true;
        startSection(bareDef.key, bareDef.title);
        continue;
      }
    }

    // Heading or "Key: value" line?
    const m = t.match(/^([A-Za-z][A-Za-z0-9 ,&/()'’–-]{1,60}):\s*(.*)$/);
    if (m) {
      const head = m[1].trim();
      const rest = m[2].trim();
      const def = SECTION_DEFS.find((d) => d.re.test(head));
      if (def) {
        sawRecognizedSection = true;
        startSection(def.key, def.title);
        if (rest) current!.blocks.push({ type: 'p', text: rest });
        continue;
      }
      if (!current && rest) {
        // Header field before any section (Contact Type, MRN, …)
        meta.push({ label: head, value: rest });
        continue;
      }
      // Unrecognized "Heading:" with no value mid-note → generic section.
      if (!rest && head.length <= 48) {
        startSection(head.toLowerCase().replace(/[^a-z0-9]+/g, '-'), head);
        continue;
      }
      // Otherwise fall through and treat as content.
    }

    const bullet = t.match(/^[-•*]\s+(.*)$/);
    const block: NoteBlock = bullet
      ? { type: 'li', text: bullet[1].trim() }
      : { type: 'p', text: t };

    if (!current) startSection('overview', 'Overview');
    current!.blocks.push(block);
  }

  const contentSections = sections.filter((s) => s.key !== 'admin');
  if (!sawRecognizedSection || contentSections.length < 2) return null;

  // Red flags: the risk section plus any explicit red-flag lines elsewhere.
  const redFlags: string[] = [];
  const pushFlag = (line: string) => {
    const cleaned = normalize(line);
    if (cleaned && !redFlags.includes(cleaned)) redFlags.push(cleaned);
  };
  // The risk/"⚑ RED FLAGS & ESCALATIONS" section IS the red-flag list in the
  // scannable format: every bullet there is a flag unless it's the explicit
  // "None …" line or old-format risk-stratification context ("Risk level:
  // Moderate…", "…risk for readmission"). The latter stays as visible context
  // below, not in the red callout.
  const RISK_CONTEXT_LINE = /^risk level\b|risk for readmission|^risk:\s/i;
  const riskSection = sections.find((s) => s.key === 'risk');
  if (riskSection) {
    for (const b of riskSection.blocks) {
      if (RED_FLAG_NEGATED.test(b.text) || RISK_CONTEXT_LINE.test(b.text)) continue;
      pushFlag(b.text);
    }
  }
  for (const s of sections) {
    if (s.key === 'risk' || s.key === 'admin') continue;
    for (const b of s.blocks) {
      if (/red[ -]?flag|escalated to|escalation (sent|raised|created)/i.test(b.text) && !RED_FLAG_NEGATED.test(b.text)) {
        pushFlag(b.text);
      }
    }
  }

  const primary: NoteSection[] = [];
  for (const key of PRIMARY_ORDER) {
    const s = sections.find((x) => x.key === key);
    if (s && s.blocks.length) primary.push(s);
  }
  // Risk section (minus what already surfaced as flags) stays visible too,
  // right after status, so "Moderate risk / stable" context isn't lost.
  if (riskSection) {
    const remaining = riskSection.blocks.filter((b) => !redFlags.includes(normalize(b.text)));
    if (remaining.length) {
      primary.splice(Math.min(1, primary.length), 0, { ...riskSection, blocks: remaining });
    }
  }

  const primaryKeys = new Set(primary.map((s) => s.key));
  const secondary = sections.filter((s) => !primaryKeys.has(s.key) && s.blocks.length > 0);

  return { meta, redFlags, primary, secondary };
}

function SectionBlocks({ blocks, compact }: { blocks: NoteBlock[]; compact?: boolean }) {
  // The shell renders at zoom 0.8 — 14/15 authored is the body-copy floor.
  const fontSize = compact ? 14 : 15;
  return (
    <div className="flex flex-col gap-1.5">
      {blocks.map((b, i) =>
        b.type === 'li' ? (
          <div key={i} className="flex gap-2" style={{ fontSize, lineHeight: 1.55, color: 'var(--cc-ink)' }}>
            <span aria-hidden style={{ color: 'var(--cc-sky-deep)' }}>•</span>
            <span className="min-w-0">{b.text}</span>
          </div>
        ) : (
          <p key={i} className="break-words" style={{ fontSize, lineHeight: 1.55, color: 'var(--cc-ink)' }}>
            {b.text}
          </p>
        ),
      )}
    </div>
  );
}

export default function CareNoteSummary({
  text,
  compact,
}: {
  text: string;
  /** Tighter spacing for the side rail. */
  compact?: boolean;
}) {
  const [showFull, setShowFull] = useState(false);
  const parsed = parseCareNote(text);

  // Graceful fallback — exactly the current plain rendering.
  if (!parsed) {
    return (
      <p className="break-words" style={{ fontSize: compact ? 14 : 15, lineHeight: 1.55, color: 'var(--cc-ink)', whiteSpace: 'pre-wrap' }}>
        {text}
      </p>
    );
  }

  const gap = compact ? 'gap-3' : 'gap-4';

  return (
    <div className={`flex flex-col ${gap}`}>
      {/* Red flags / escalations — always first, highlighted */}
      {parsed.redFlags.length > 0 && (
        <div
          className="rounded-xl p-3"
          style={{ background: 'var(--cc-red-bg)', border: '1px solid rgba(210,85,63,0.25)' }}
        >
          <div className="mb-2 flex items-center gap-1.5">
            <AlertTriangle size={14} style={{ color: 'var(--cc-red)' }} />
            <span
              className="text-xs font-bold uppercase"
              style={{ color: 'var(--cc-red)', letterSpacing: '0.1em' }}
            >
              Red flags
            </span>
          </div>
          <div className="flex flex-col gap-1">
            {parsed.redFlags.map((f, i) => (
              <div key={i} className="flex gap-2" style={{ fontSize: compact ? 14 : 15, lineHeight: 1.55, color: 'var(--cc-ink)' }}>
                <span aria-hidden style={{ color: 'var(--cc-red)' }}>•</span>
                <span className="min-w-0">{f}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Primary sections: Status → Risk context → Meds → Follow-ups → Plan */}
      {parsed.primary.map((s) => (
        <div key={s.key}>
          <div className="mb-1.5 flex items-center gap-1.5">
            {SECTION_ICON[s.key] ?? null}
            <span className="cc-eyebrow">{s.title}</span>
          </div>
          <SectionBlocks blocks={s.blocks} compact={compact} />
        </div>
      ))}

      {/* Everything else collapses behind a toggle */}
      {(parsed.secondary.length > 0 || parsed.meta.length > 0) && (
        <div>
          <button
            type="button"
            onClick={() => setShowFull((v) => !v)}
            aria-expanded={showFull}
            className="-ml-1 inline-flex min-h-[32px] items-center gap-1 rounded-lg px-1 text-[13px] font-semibold transition-colors hover:underline"
            style={{ color: 'var(--cc-sky-deep)' }}
          >
            {showFull ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            {showFull ? 'Hide full note' : 'Full note'}
          </button>

          {showFull && (
            <div className="mt-2 flex flex-col gap-4 rounded-xl p-4" style={{ background: 'var(--cc-paper-2)' }}>
              {parsed.meta.length > 0 && (
                <div className="grid grid-cols-2 gap-x-4 gap-y-2">
                  {parsed.meta.map((m) => (
                    <div key={m.label} className="min-w-0">
                      <span className="text-xs font-semibold uppercase" style={{ color: 'var(--cc-ink-soft)', letterSpacing: '0.08em' }}>
                        {m.label}
                      </span>
                      <p className="truncate text-[13px]" style={{ color: 'var(--cc-ink)' }} title={m.value}>
                        {m.value}
                      </p>
                    </div>
                  ))}
                </div>
              )}
              {parsed.secondary.map((s) => (
                <div key={s.key}>
                  <div className="cc-eyebrow mb-1.5">{s.title}</div>
                  <SectionBlocks blocks={s.blocks} compact />
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
