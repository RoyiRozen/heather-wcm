/**
 * Composite escalation summary for the Clinician Dashboard.
 *
 * When a patient trips several concerns in one call the dashboard should read as
 * ONE composite ("YELLOW — 3 concurrent: weight +4, missed meds, shortness of
 * breath") rather than a row of disconnected chips. This module derives that
 * summary: the overall zone, the count of open escalations, and a short,
 * de-duplicated signal label per concern.
 *
 * Signal labels mirror the backend clinical categories
 * (`normalizeEscalationCategory` in packages/triage/src/escalation-prompts.ts);
 * the backend can't be imported into the Vite bundle, so keep them in sync.
 */
import type { Escalation } from '../../api';
import { openEscalationsZone, type EscalationZone } from './zones';

/**
 * Cluster-to-RED rule — HOW MANY concurrent YELLOWs compose to a RED.
 *
 * TODO(Brock): the clinical threshold is still being defined and needs Dr.
 * Daniels sign-off. Until then the composite zone is the WORST INDIVIDUAL zone
 * (no elevation) — i.e. three YELLOWs still read as YELLOW, just grouped. When
 * the rule lands, set this to the agreed N (e.g. 3) and elevation turns on with
 * no other change. Leaving it `null` keeps us from shipping an unsanctioned
 * clinical rule.
 */
export const YELLOW_CLUSTER_TO_RED_THRESHOLD: number | null = null;

/** Short, human label per clinical category (mirrors backend categories). */
const CATEGORY_LABEL: Record<string, string> = {
  weight: 'weight gain',
  edema: 'swelling',
  dyspnea: 'shortness of breath',
  'chest-pain': 'chest pain / syncope',
  hypotension: 'lightheaded / fall risk',
  hypoperfusion: 'hypoperfusion',
  'medication-dosing': 'dosing error',
  'medication-adherence': 'missed meds',
  'rescue-inhaler': 'rescue inhaler overuse',
  copd: 'COPD flare',
  infection: 'infection / fever',
  fatigue: 'severe fatigue',
};

/**
 * Map a (possibly re-worded) promptType to a stable clinical category. Mirror of
 * the backend `normalizeEscalationCategory`; order matters (most specific first).
 */
export function escalationCategory(promptType: string): string {
  const n = (promptType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
  if (/(^|-)weight/.test(n)) return 'weight';
  if (/(^|-)edema|swelling/.test(n)) return 'edema';
  if (/dyspnea|breath|short-of-breath/.test(n)) return 'dyspnea';
  if (/chest-pain|syncope|faint/.test(n)) return 'chest-pain';
  if (/hypotension|fall-risk|lighthead|dizz/.test(n)) return 'hypotension';
  if (/hypoperfusion/.test(n)) return 'hypoperfusion';
  if (/dosing-error|dosing|overdose|double-dose/.test(n)) return 'medication-dosing';
  if (/non-adherence|adherence|missed-dose|skipping/.test(n)) return 'medication-adherence';
  if (/rescue-inhaler|inhaler-overuse/.test(n)) return 'rescue-inhaler';
  if (/copd/.test(n)) return 'copd';
  if (/infection|fever/.test(n)) return 'infection';
  if (/fatigue/.test(n)) return 'fatigue';
  return n || 'concern';
}

/** A short signal label for one escalation, e.g. "weight +4", "missed meds". */
export function summarizeEscalationSignal(esc: Escalation): string {
  const category = escalationCategory(esc.promptType);
  if (category === 'weight') {
    const m = /(\d+(?:\.\d+)?)\s*(?:lbs?|pounds?)/i.exec(esc.reason || '');
    if (m) return `weight +${m[1]}`;
  }
  return CATEGORY_LABEL[category] ?? category.replace(/-/g, ' ');
}

export interface CompositeEscalation {
  /** Zone shown on the card — worst individual zone, elevated only if the
   *  (currently disabled) cluster rule applies. */
  zone: EscalationZone;
  /** Worst individual zone before any cluster elevation. */
  baseZone: EscalationZone;
  /** True when the cluster rule raised the zone above the worst individual. */
  elevated: boolean;
  /** Number of open (unresolved) escalations. */
  count: number;
  /** De-duplicated short signal labels, most severe first. */
  signals: string[];
  /** The open escalations, emergency-first. */
  open: Escalation[];
}

/**
 * Derive the composite view of a patient's open escalations. Returns null when
 * nothing is open; no open escalation is not an escalation zone.
 */
export function deriveCompositeEscalation(escalations: Escalation[]): CompositeEscalation | null {
  const open = escalations
    .filter((e) => e.status !== 'resolved')
    .sort((a, b) => (a.level === 'emergency' ? -1 : b.level === 'emergency' ? 1 : 0));

  const baseZone = openEscalationsZone(open);
  if (!baseZone) return null;

  let zone = baseZone;
  let elevated = false;
  if (baseZone === 'yellow' && YELLOW_CLUSTER_TO_RED_THRESHOLD != null) {
    const yellowCount = open.filter((e) => e.level !== 'emergency').length;
    if (yellowCount >= YELLOW_CLUSTER_TO_RED_THRESHOLD) {
      zone = 'red';
      elevated = true;
    }
  }

  // De-duplicate signal labels while preserving the emergency-first order.
  const signals: string[] = [];
  for (const e of open) {
    const label = summarizeEscalationSignal(e);
    if (!signals.includes(label)) signals.push(label);
  }

  return { zone, baseZone, elevated, count: open.length, signals, open };
}
