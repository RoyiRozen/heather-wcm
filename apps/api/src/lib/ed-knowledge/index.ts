/**
 * Runtime access to the ED knowledge bank (clinical/ed_knowledge_bank.v1.json)
 * and Brock's medication reference (clinical/ed_medication_reference.v1.json).
 *
 * Fail-closed like the other clinical/*.json loaders: a file that is missing,
 * malformed, or unsigned (`reviewedBy` empty) loads as null, and callers defer.
 * Brock's authorship is the sign-off for WCM ED testing (Royi, 2026-09-22);
 * ED-clinician review is tracked (`edClinicianReview`) but does not gate.
 *
 * Which conditions a patient may be answered from is per organization
 * (config/ed-knowledge-sites.json). All 11 conditions load and validate; only
 * enabled ones are returned. ED_KNOWLEDGE_DEFAULT_SITE (optional) names the
 * site whose conditions a missing or unlisted org borrows; see
 * resolveEdKnowledgeSite.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLogger } from '../../../../../packages/common/src/logger';
import {
  ED_KB_CONDITION_IDS,
  isEdKbConditionId,
  type EdKbConditionId,
  type EdKnowledgeBank,
  type EdMedicationReference,
  type KbCondition,
  type KbMedication,
} from './types';

export * from './types';

const logger = createLogger('ed-knowledge');

/**
 * The repo root that holds clinical/ and config/. From source
 * (apps/api/src/lib/ed-knowledge) that is five levels up; from the compiled
 * copy Railway runs (dist/apps/api/src/lib/ed-knowledge) five levels up is
 * dist/, which has no clinical/ folder, so the bank loaded as null and every
 * ED call ran without it. Same fix as resolveWoundCareRepoRoot (wound-care/tree.ts).
 */
export function resolveEdKnowledgeRepoRoot(
  dir: string,
  exists: (path: string) => boolean = existsSync
): string {
  const fromSource = resolve(dir, '../../../../..');
  if (exists(resolve(fromSource, 'clinical/ed_knowledge_bank.v1.json'))) return fromSource;
  return resolve(fromSource, '..');
}

const REPO_ROOT = resolveEdKnowledgeRepoRoot(__dirname);
export const ED_KB_PATH = resolve(REPO_ROOT, 'clinical/ed_knowledge_bank.v1.json');
export const ED_MEDS_PATH = resolve(REPO_ROOT, 'clinical/ed_medication_reference.v1.json');
export const ED_SITES_PATH = resolve(REPO_ROOT, 'config/ed-knowledge-sites.json');

export function validateEdKnowledgeBank(raw: unknown): EdKnowledgeBank {
  const bank = raw as EdKnowledgeBank;
  if (!bank || bank.schema !== 'ed_knowledge_bank') throw new Error('ed_knowledge_bank: wrong or missing schema');
  const ids = new Set(bank.conditions?.map((c) => c.id));
  for (const id of ED_KB_CONDITION_IDS) {
    if (!ids.has(id)) throw new Error(`ed_knowledge_bank: condition ${id} missing`);
  }
  for (const c of bank.conditions) {
    for (const f of c.redFlags) {
      if (f.tier !== 'RED' && f.tier !== 'YELLOW') throw new Error(`ed_knowledge_bank: ${f.id} has no tier`);
    }
    if (!c.plainExplanation?.text || !c.assessmentQuestions.length || !c.redFlags.length) {
      throw new Error(`ed_knowledge_bank: ${c.id} has an empty required section`);
    }
  }
  return bank;
}

let cachedBank: EdKnowledgeBank | null | undefined;
let cachedMeds: EdMedicationReference | null | undefined;
let cachedSites: SitesConfig | undefined;
/** ED_KNOWLEDGE_DEFAULT_SITE values already warned about (warn once per value). */
const warnedInvalidDefaultSites = new Set<string>();

/** The signed bank, or null (missing / malformed / unsigned → callers defer). */
export function loadEdKnowledgeBank(path = ED_KB_PATH): EdKnowledgeBank | null {
  if (path === ED_KB_PATH && cachedBank !== undefined) return cachedBank;
  let bank: EdKnowledgeBank | null = null;
  try {
    const parsed = validateEdKnowledgeBank(JSON.parse(readFileSync(path, 'utf8')));
    bank = parsed.reviewedBy?.trim() ? parsed : null;
  } catch {
    bank = null;
  }
  if (path === ED_KB_PATH) cachedBank = bank;
  return bank;
}

export function loadEdMedicationReference(path = ED_MEDS_PATH): EdMedicationReference | null {
  if (path === ED_MEDS_PATH && cachedMeds !== undefined) return cachedMeds;
  let meds: EdMedicationReference | null = null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as EdMedicationReference;
    meds = parsed.schema === 'ed_medication_reference' && parsed.reviewedBy?.trim() ? parsed : null;
  } catch {
    meds = null;
  }
  if (path === ED_MEDS_PATH) cachedMeds = meds;
  return meds;
}

/** Test seam. */
export function resetEdKnowledgeCaches(): void {
  cachedBank = undefined;
  cachedMeds = undefined;
  cachedSites = undefined;
  warnedInvalidDefaultSites.clear();
}

// ─── Per-site enabled conditions ────────────────────────────────────────────

interface SitesConfig {
  default: EdKbConditionId[];
  sites: Record<string, EdKbConditionId[]>;
}

function loadSites(): SitesConfig {
  if (cachedSites) return cachedSites;
  const raw = JSON.parse(readFileSync(ED_SITES_PATH, 'utf8')) as { default?: unknown; sites?: Record<string, unknown> };
  const clean = (v: unknown): EdKbConditionId[] => (Array.isArray(v) ? v.filter(isEdKbConditionId) : []);
  cachedSites = {
    default: clean(raw.default),
    sites: Object.fromEntries(Object.entries(raw.sites ?? {}).map(([k, v]) => [k, clean(v)])),
  };
  return cachedSites;
}

export interface VirtualUrgentCareLink {
  label: string;
  url?: string | null;
  phone?: string | null;
}

/** The org's virtual urgent care booking link, or null (never offered). */
export function virtualUrgentCareForOrg(orgSlug: string | null | undefined): VirtualUrgentCareLink | null {
  if (!orgSlug) return null;
  const raw = JSON.parse(readFileSync(ED_SITES_PATH, 'utf8')) as { virtualUrgentCare?: Record<string, VirtualUrgentCareLink | null> };
  const link = raw.virtualUrgentCare?.[orgSlug] ?? null;
  return link && (link.url || link.phone) ? link : null;
}

export function enabledConditionsForOrg(orgSlug: string | null | undefined): EdKbConditionId[] {
  const sites = loadSites();
  return (orgSlug && sites.sites[orgSlug]) || sites.default;
}

// ─── Default site for a missing / unlisted org (ED_KNOWLEDGE_DEFAULT_SITE) ──

export const ED_KNOWLEDGE_DEFAULT_SITE_ENV = 'ED_KNOWLEDGE_DEFAULT_SITE';

export interface EdKnowledgeSite {
  /** The `sites` key whose conditions apply; null = the config's `default`. */
  siteKey: string | null;
  enabled: EdKbConditionId[];
  /** True only when ED_KNOWLEDGE_DEFAULT_SITE stood in for the patient's org. */
  defaultSiteUsed: boolean;
}

/**
 * Which site's conditions a patient's org gets.
 *
 * A listed org always gets its own list (the env never overrides it). A missing
 * org or one not in `sites` gets `default` (empty = fail closed), UNLESS
 * ED_KNOWLEDGE_DEFAULT_SITE names a listed site, in which case it borrows that
 * site's conditions. This is Royi's "remove the org dependency for now"
 * (2026-09-28), kept reversible: unset the env and behavior is exactly the
 * pre-existing fail-closed lookup. A value that names no site is treated as
 * unset and warned about once per value.
 *
 * Callers must only ask this for patients ALREADY classified as ED patients
 * (isEdPatientRecord): the default site widens which ED conditions an ED
 * patient may be answered from, never who counts as an ED patient.
 */
export function resolveEdKnowledgeSite(
  orgSlug: string | null | undefined,
  envValue: string | undefined = process.env[ED_KNOWLEDGE_DEFAULT_SITE_ENV]
): EdKnowledgeSite {
  const sites = loadSites();
  const isListed = (key: string) => Object.prototype.hasOwnProperty.call(sites.sites, key);
  if (orgSlug && isListed(orgSlug)) {
    return { siteKey: orgSlug, enabled: sites.sites[orgSlug], defaultSiteUsed: false };
  }
  const fallback = envValue?.trim().toLowerCase();
  if (fallback) {
    if (isListed(fallback)) {
      return { siteKey: fallback, enabled: sites.sites[fallback], defaultSiteUsed: true };
    }
    if (!warnedInvalidDefaultSites.has(fallback)) {
      warnedInvalidDefaultSites.add(fallback);
      logger.warn('ED_KNOWLEDGE_DEFAULT_SITE names no site in config/ed-knowledge-sites.json; ignoring it', {
        callflowEvent: 'ed.kb.default_site_invalid',
        siteKey: fallback,
      });
    }
  }
  return { siteKey: null, enabled: sites.default, defaultSiteUsed: false };
}

// ─── Patient → condition(s) ─────────────────────────────────────────────────

/** The three keyed ED diagnoses (patients.ed_diagnosis) → knowledge-bank conditions. */
const KEYED_TO_KB: Record<string, EdKbConditionId[]> = {
  chest_pain_normal_workup: ['low_risk_chest_pain'],
  abdominal_pain_normal_workup: ['abdominal_pain'],
  // "Infection on oral antibiotics" spans three conditions; the diagnosis text narrows it.
  infection_antibiotics: ['uti', 'pyelonephritis', 'cellulitis', 'pneumonia'],
};

const TEXT_TO_KB: Array<[RegExp, EdKbConditionId]> = [
  [/pyelo|kidney infection/i, 'pyelonephritis'],
  [/\buti\b|urinary tract|cystitis|bladder infection/i, 'uti'],
  [/cellulitis|skin infection/i, 'cellulitis'],
  [/pneumonia|\bcap\b/i, 'pneumonia'],
  [/chest pain/i, 'low_risk_chest_pain'],
  [/abdominal pain|belly pain|stomach pain/i, 'abdominal_pain'],
  [/\buri\b|upper respiratory|common cold/i, 'uri'],
  [/laceration|sutures|stitches/i, 'laceration_repair'],
  [/asthma|copd/i, 'asthma_copd'],
  [/gastroenteritis|vomiting|diarrh/i, 'gi_illness'],
  [/dehydration/i, 'dehydration'],
];

/**
 * Which enabled conditions apply to this patient. A keyed diagnosis narrows by
 * the free-text diagnosis when it can; when it cannot (an infection patient whose
 * text names no infection), every candidate stays, so red flags are the UNION —
 * over-inclusive on purpose. Returns [] when nothing applies.
 */
export function resolveKbConditions(input: {
  edDiagnosis?: string | null;
  diagnosisText?: string | null;
  enabled: EdKbConditionId[];
}): EdKbConditionId[] {
  const enabled = new Set(input.enabled);
  const text = input.diagnosisText ?? '';
  const fromText = TEXT_TO_KB.filter(([re]) => re.test(text)).map(([, id]) => id);
  const keyed = input.edDiagnosis ? KEYED_TO_KB[input.edDiagnosis] : undefined;

  let candidates: EdKbConditionId[];
  if (keyed) {
    const narrowed = keyed.filter((id) => fromText.includes(id));
    candidates = narrowed.length ? narrowed : keyed;
  } else {
    candidates = fromText;
  }
  return [...new Set(candidates)].filter((id) => enabled.has(id));
}

export function getKbConditions(bank: EdKnowledgeBank, ids: EdKbConditionId[]): KbCondition[] {
  return ids.map((id) => bank.conditions.find((c) => c.id === id)).filter((c): c is KbCondition => Boolean(c));
}

// ─── Medication lookup ──────────────────────────────────────────────────────

export function normalizeMedName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b\d+(\.\d+)?\s*(mg|mcg|g|ml|units?|%)\b/g, '')
    .replace(/\b(tablets?|capsules?|tabs?|caps?|oral|po|iv|extended[- ]release|er|xr|ds)\b/g, '')
    .replace(/[^a-z0-9' -]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Does this record name `query` as a generic or brand/alias? */
export function medicationMatches(med: KbMedication, query: string): boolean {
  const q = normalizeMedName(query);
  if (!q) return false;
  const names = [...med.generics, ...med.brands].map((n) => normalizeMedName(n));
  return names.some((n) => n === q || (q.length >= 4 && (n.startsWith(q) || q.startsWith(n))));
}

/**
 * ED pilot program (F7): rows for a drug that belong to the patient's own
 * condition(s) ONLY, so a UTI patient's acetaminophen question never gets the
 * chest-pain row ("Used for: chest wall pain..."). No conditions known = every
 * row, as findMedications. Empty when the reference has no row for their
 * condition (the caller then says nothing from the reference).
 */
export function findMedicationsForConditions(
  ref: EdMedicationReference,
  query: string,
  conditions: EdKbConditionId[]
): KbMedication[] {
  const hits = findMedications(ref, query, conditions);
  if (!conditions.length) return hits;
  return hits.filter((m) => m.conditions.some((c) => conditions.includes(c)));
}

/** All rows for a drug, rows for the patient's condition(s) first. */
export function findMedications(
  ref: EdMedicationReference,
  query: string,
  preferConditions: EdKbConditionId[] = []
): KbMedication[] {
  const hits = ref.medications.filter((m) => medicationMatches(m, query));
  const rank = (m: KbMedication) => (m.conditions.some((c) => preferConditions.includes(c)) ? 0 : 1);
  return [...hits].sort((a, b) => rank(a) - rank(b));
}
