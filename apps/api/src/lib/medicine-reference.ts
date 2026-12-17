/**
 * openFDA medicine reference — the "FDA query tool" (FEATURE_MEDICINE_REFERENCE).
 *
 * Gathers US FDA drug-label data (openFDA /drug/label) for a patient's
 * medications ONCE at enrollment and caches it, so Heather can reference what a
 * drug is for, how it works, and its safety profile without a live API call on
 * the phone (measured openFDA latency is ~0.9s — far too slow for a voice turn).
 *
 * Design:
 * - Keyed by normalized active ingredient. A drug is fetched at most once
 *   globally; every later enrollment that names it hits the cache.
 * - Fetch failures are recorded ('not_found' / 'error') so a missing drug is
 *   not re-hammered on every enrollment.
 * - Best-effort and dark by default: enrollment must never fail or slow down
 *   because the FDA gather did, and the flag keeps it off until switched on.
 * - openFDA's own terms: for general education only, not clinical decisions —
 *   the trimmed excerpts here feed Heather's lay guidance, which always defers
 *   specifics to the care team (existing guardrails).
 */
import { BRAND_TO_GENERIC } from '../../../../packages/models/src/clinical-knowledge';
import { createLogger } from '../../../../packages/common/src/logger';
import { OpenAIClient } from '../../../../packages/models/src/openai-client';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import {
  medicineReferenceRepository,
} from '../../../../packages/storage/src/repositories/medicine-reference-repository';
import type { MedicineReference } from '../../../../packages/storage/src/db';
import {
  MEDICINE_DOSE_FORM_WORDS,
  MEDICINE_FREQUENCY_WORDS,
  brandNamesForGeneric,
  getMedicationLayTerm,
  titleCaseMedicineName,
} from '../../../../packages/models/src/clinical-knowledge';
import { canonicalMedicineKey, medicineNameKey } from '../../../../packages/triage/src/paper-facts/lookup';
import { isPaperFactsEnabled } from '../../../../packages/triage/src/paper-facts/settings';
import { dischargeMedicationsFromCaseContext } from './discharge-medication-sync';
import { parseDischargeMedication } from './discharge-medication-reconciliation';
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from './feature-flags';
import { isEdDiagnosisKey } from './ed-diagnosis-modules';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';

const logger = createLogger('medicine-reference');

/** Whole-word dose forms and release qualifiers (the list moved to clinical-knowledge, unchanged). */
const DOSE_FORM_WORDS_RE = new RegExp(`\\b(${MEDICINE_DOSE_FORM_WORDS.join('|')})\\b`, 'g');
/** Whole-word frequency words (the list moved to clinical-knowledge, unchanged). */
const FREQUENCY_WORDS_RE = new RegExp(`\\b(${MEDICINE_FREQUENCY_WORDS.join('|')})\\b`, 'g');

const OPENFDA_LABEL_URL = 'https://api.fda.gov/drug/label.json';
// DailyMed (NLM) SPL service — free, no key, public-domain. Used ONLY to fill
// physical appearance when openFDA's label `description` omits it; DailyMed
// carries color/shape/size/score/imprint as structured SPL <characteristic>
// elements that openFDA does not expose.
const DAILYMED_SPLS_URL = 'https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json';
const dailyMedSplXmlUrl = (setid: string) =>
  `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls/${encodeURIComponent(setid)}.xml`;
const FETCH_TIMEOUT_MS = 6000;
/** SPL fields run to thousands of chars; trim so rows stay small and Heather does not read clinician text verbatim. */
const MAX_FIELD_CHARS = 600;
/** Re-fetch a cached drug only if the cache is older than this (labels change rarely). */
const REFRESH_AFTER_DAYS = 90;
/**
 * How long a `not_found` / `error` row suppresses another openFDA call. Short,
 * because these rows record a failure rather than an answer — a transient
 * timeout must not become a permanent global blind spot for that drug.
 */
const RETRY_FAILED_AFTER_HOURS = 24;

// BRAND_TO_GENERIC moved to packages/models/clinical-knowledge (3.3, 2026-08-20)
// so the voice adherence tool can resolve brands too; imported above.

/**
 * Reduce a free-text medication name ("Carvedilol 6.25mg Tablet ER") to a
 * normalized active-ingredient key ("carvedilol"). Strips dose, form, and
 * frequency noise, then maps known brands to their generic.
 */
export function normalizeIngredient(medicationName: string): string {
  let s = medicationName.toLowerCase().trim();
  // Drop anything parenthetical, and dose/strength tokens.
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s.replace(/\b\d+(\.\d+)?\s?(mg|mcg|g|ml|units?|iu|%)\b/g, ' ');
  s = s.replace(/\b\d+(\.\d+)?\s?\/\s?\d+(\.\d+)?\b/g, ' '); // 24/26 combos
  // Drop dose forms and release qualifiers.
  s = s.replace(DOSE_FORM_WORDS_RE, ' ');
  // Drop frequency words.
  s = s.replace(FREQUENCY_WORDS_RE, ' ');
  // Drop trailing salt forms so "metoprolol succinate" and "Toprol XL" collapse
  // to one key. Only the adjunct salts — never sodium/potassium/calcium/chloride,
  // which can be the active ingredient themselves (e.g. potassium chloride).
  s = s.replace(
    /\b(succinate|tartrate|bitartrate|hydrochloride|hcl|mesylate|besylate|maleate|fumarate|hydrobromide)\b/g,
    ' '
  );
  s = s.replace(/[^a-z\s/-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return BRAND_TO_GENERIC[s] ?? s;
}

/** Unique, non-empty, in first-seen order. */
function uniqueKeys(keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) if (key && !out.includes(key)) out.push(key);
  return out;
}

/** The canonical key and its legacy spellings ("a b", "a/b", "a-b"). */
function canonicalKeyForms(canonical: string): string[] {
  return uniqueKeys([canonical, canonical.replace(/ /g, '/'), canonical.replace(/ /g, '-')]);
}

/**
 * Program decision W3-5 (ED pilot final review, P1-6): every PAPER_FACTS change
 * to the medicine database (the tolerant multi-key lookup, the other names and
 * their guidance sentence, the canonical gather keys) is for the ED lane only.
 * Heart failure lookups and gathers are byte-identical to origin/main, so a
 * caller says `lane: 'ed'` explicitly; anything else is today's behavior.
 */
export interface MedicineLaneOptions {
  lane?: 'ed' | 'other';
}

function paperFactsLookupOn(opts: MedicineLaneOptions | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return opts?.lane === 'ed' && isPaperFactsEnabled(env);
}

/**
 * The ED lane for a patient row, the same rule as `isEdPatientRecord`
 * (ed-discharge-context.ts, whose import graph is too large to pull in here):
 * a keyed ED diagnosis, or the ED protocol route with the protocol enabled.
 */
export function medicineLaneForPatient(patient: { edDiagnosis?: string | null; conditionRoute?: string | null }): 'ed' | 'other' {
  return isEdDiagnosisKey(patient.edDiagnosis) || (isEdDischargeProtocolEnabled() && patient.conditionRoute === 'general')
    ? 'ed'
    : 'other';
}

/**
 * PAPER_FACTS (section 3.9 item 3): the keys a lookup tries, in order. The
 * existing `normalizeIngredient` key first (rows already stored under it keep
 * working), then the canonical key (`medicineNameKey`, then the brand map on the
 * whole key), then the canonical key with its spaces as "/" and as "-" (legacy
 * rows stored under those spellings), without duplicates.
 * "Entresto 24/26 mg" gives "entresto /", then "sacubitril valsartan", ...;
 * "potassium chloride 20 MEQ Tablet ER" gives "potassium chloride meq", then
 * "potassium chloride", ...
 * PAPER_FACTS off: only today's key (the lookup reads exactly as on origin/main).
 */
export function medicineLookupKeys(
  medicationName: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: MedicineLaneOptions = {}
): string[] {
  const legacy = normalizeIngredient(medicationName);
  if (!paperFactsLookupOn(opts, env)) return legacy ? [legacy] : [];
  return uniqueKeys([legacy, ...canonicalKeyForms(canonicalMedicineKey(medicationName))]);
}

/** One medicine the gather fetches: the key its row is stored under, and the name it came from. */
export interface MedicineGatherEntry {
  key: string;
  name: string;
}

/**
 * What the patient gather fetches, deduped by key, in first-seen order.
 * PAPER_FACTS off: exactly today's input (the raw case-context lines, then the
 * medication rows, keyed by `normalizeIngredient`). On (section 3.9 item 4):
 * each case-context line is read with `parseDischargeMedication` and gathered by
 * the parsed name (a line it cannot read is kept as it was), and every key is the
 * canonical key, so "sacubitril-valsartan 24-26 mg, 1 tablet by mouth twice
 * daily" with its START marker stops becoming "sacubitril-valsartan - by mouth
 * start" and becomes "sacubitril valsartan".
 */
export function medicineGatherInput(
  input: { caseContextLines: string[]; rowNames: string[] },
  env: NodeJS.ProcessEnv = process.env,
  opts: MedicineLaneOptions = {}
): MedicineGatherEntry[] {
  const byKey = new Map<string, string>();
  if (!paperFactsLookupOn(opts, env)) {
    const names = new Set<string>();
    for (const medName of input.caseContextLines) if (medName) names.add(medName);
    for (const rowName of input.rowNames) if (rowName) names.add(rowName);
    for (const name of names) {
      const key = normalizeIngredient(name);
      if (key && !byKey.has(key)) byKey.set(key, name);
    }
  } else {
    const names: string[] = [];
    for (const line of input.caseContextLines) {
      if (!line) continue;
      names.push(parseDischargeMedication(line)?.medicationName ?? line);
    }
    for (const rowName of input.rowNames) if (rowName) names.push(rowName);
    for (const name of names) {
      const key = canonicalMedicineKey(name);
      if (key && !byKey.has(key)) byKey.set(key, name);
    }
  }
  return [...byKey.entries()].map(([key, name]) => ({ key, name }));
}

/**
 * The parts of a combination medicine ("sacubitril-valsartan",
 * "Sacubitril/Valsartan", "hydrochlorothiazide + lisinopril", or a brand whose
 * generic has two or more words, such as Entresto), each as a name key. Fewer
 * than two parts: not a combination.
 */
function combinationParts(name: string, canonical: string): string[] {
  const folded = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const parts = folded
    .split(/[/+]|\band\b|(?<=[a-z])-(?=[a-z])/)
    .map((part) => medicineNameKey(part))
    .filter(Boolean);
  if (parts.length >= 2) return parts;
  const tokens = canonical.split(' ').filter(Boolean);
  return tokens.length >= 2 && brandNamesForGeneric(canonical).length > 0 ? tokens : [];
}

/**
 * The openFDA search terms for one canonical key, in order: the key itself; for
 * a combination with no hit by its generic phrase, the "X and Y" form (openFDA
 * writes "SACUBITRIL AND VALSARTAN"), then each brand from the brand map.
 */
function openFdaQueriesFor(canonical: string, name: string): string[] {
  const parts = combinationParts(name, canonical);
  if (parts.length < 2) return [canonical];
  const andForm =
    parts.length === 2 ? `${parts[0]} and ${parts[1]}` : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return uniqueKeys([canonical, andForm, ...brandNamesForGeneric(canonical)]);
}

export function trimField(value: unknown): string | null {
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_FIELD_CHARS ? `${cleaned.slice(0, MAX_FIELD_CHARS)}…` : cleaned;
}

export interface OpenFdaExtract {
  displayName: string | null;
  fdaGenericName: string | null;
  fdaBrandName: string | null;
  purpose: string | null;
  howItWorks: string | null;
  commonSideEffects: string | null;
  safetyPregnancy: string | null;
  safetyNursing: string | null;
  safetyPopulations: string | null;
  /** Physical appearance (color/shape/imprint) from the label `description`. */
  appearance: string | null;
}

/** Fetch one openFDA label. Returns the extracted subset, or a status. */
async function fetchOpenFdaLabel(
  query: string
): Promise<{ status: 'ok'; data: OpenFdaExtract } | { status: 'not_found' | 'error' }> {
  const apiKey = process.env.OPENFDA_API_KEY?.trim();
  // Match on generic, brand, or substance so both "furosemide" and "Lasix" hit.
  const term = query.replace(/"/g, '');
  const search = `(openfda.generic_name:"${term}"+openfda.brand_name:"${term}"+openfda.substance_name:"${term}")`;
  const url =
    `${OPENFDA_LABEL_URL}?search=${encodeURIComponent(search)}&limit=1` +
    (apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    // openFDA returns 404 with a NOT_FOUND error object when nothing matches.
    if (res.status === 404) return { status: 'not_found' };
    if (!res.ok) {
      logger.warn('openFDA label fetch non-OK', { query, httpStatus: res.status });
      return { status: 'error' };
    }
    const json = (await res.json()) as { results?: Array<Record<string, unknown>> };
    const r = json.results?.[0];
    if (!r) return { status: 'not_found' };
    const of = (r.openfda ?? {}) as Record<string, unknown>;
    const generic = trimField(of.generic_name);
    const brand = trimField(of.brand_name);
    return {
      status: 'ok',
      data: {
        displayName: generic ?? brand ?? query,
        fdaGenericName: generic,
        fdaBrandName: brand,
        purpose: trimField(r.indications_and_usage),
        howItWorks: trimField(r.mechanism_of_action),
        commonSideEffects: trimField(r.adverse_reactions),
        safetyPregnancy: trimField(r.pregnancy),
        safetyNursing: trimField(r.nursing_mothers),
        safetyPopulations: trimField(r.use_in_specific_populations),
        // `description` is the SPL section that carries color/shape/imprint when
        // the manufacturer supplies it. Often absent — null is a normal outcome,
        // not an error, and the tool result turns it into an honest "check the
        // bottle" rather than a guess.
        appearance: trimField(r.description),
      },
    };
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      logger.warn('openFDA label fetch timed out', { query });
    } else {
      logger.warn('openFDA label fetch failed', { query, error: (error as Error)?.message });
    }
    return { status: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

/** Structured physical characteristics pulled from an SPL's <characteristic> elements. */
export interface SplCharacteristics {
  colors: string[];
  shape: string | null;
  /** e.g. "8 mm". */
  size: string | null;
  /** SPL SPLSCORE: 1 = not scored, 2 = halves, 4 = quarters. */
  score: number | null;
  imprint: string | null;
}

/** DailyMed appearance is disabled only by an explicit opt-out; on by default within the parent feature. */
function isDailyMedAppearanceEnabled(): boolean {
  return process.env.MEDICINE_REFERENCE_DAILYMED !== 'false';
}

/**
 * Pull the physical-characteristic values out of SPL XML. Deliberately a
 * lightweight regex parse, not a full XML tree: we want five short factual
 * values (color/shape/size/score/imprint), each an SPL <characteristic> block
 * whose <code code="SPL…"> names the field and whose <value> carries the value
 * as a CE displayName, a PQ value+unit, an ST inner text, or an INT value.
 * Unit-testable; the network fetch below feeds it.
 */
export function parseSplCharacteristics(xml: string): SplCharacteristics {
  const result: SplCharacteristics = { colors: [], shape: null, size: null, score: null, imprint: null };
  if (!xml || typeof xml !== 'string') return result;

  const blocks = xml.match(/<characteristic\b[\s\S]*?<\/characteristic>/gi) ?? [];
  for (const block of blocks) {
    const code = block.match(/<code\b[^>]*\bcode="(SPL[A-Z]+)"/i)?.[1]?.toUpperCase();
    if (!code) continue;
    const displayName = block.match(/\bdisplayName="([^"]+)"/i)?.[1]?.trim();
    const valueAttr = block.match(/<value\b[^>]*\bvalue="([^"]+)"/i)?.[1]?.trim();
    const unit = block.match(/<value\b[^>]*\bunit="([^"]+)"/i)?.[1]?.trim();
    const innerText = block.match(/<value\b[^>]*>([^<]+)<\/value>/i)?.[1]?.trim();

    switch (code) {
      case 'SPLCOLOR':
        if (displayName) result.colors.push(displayName);
        break;
      case 'SPLSHAPE':
        if (displayName && !result.shape) result.shape = displayName;
        break;
      case 'SPLSIZE':
        if (valueAttr && !result.size) result.size = unit ? `${valueAttr} ${unit}` : valueAttr;
        break;
      case 'SPLSCORE': {
        const n = Number(valueAttr ?? innerText);
        if (Number.isFinite(n) && result.score == null) result.score = n;
        break;
      }
      case 'SPLIMPRINT': {
        const t = innerText ?? displayName;
        if (t && !result.imprint) result.imprint = t;
        break;
      }
    }
  }
  return result;
}

/**
 * Turn structured characteristics into ONE plain factual line, e.g.
 * "White, round, 8 mm, scored, imprinted with “40 M”." Returns null when the
 * SPL carried no usable physical data, so the caller leaves appearance null and
 * the tool result stays honest ("check the bottle"). Not lay-simplified — this
 * is factual label data, same register as openFDA's `description`.
 */
export function composeAppearanceFromCharacteristics(chars: SplCharacteristics): string | null {
  const parts: string[] = [];
  if (chars.colors.length > 0) {
    const colors = [...new Set(chars.colors.map((c) => c.toLowerCase()))];
    // Read as a spoken list: "white", "white and yellow", "white, yellow, and pink".
    const phrase =
      colors.length <= 2
        ? colors.join(' and ')
        : `${colors.slice(0, -1).join(', ')}, and ${colors[colors.length - 1]}`;
    parts.push(phrase);
  }
  if (chars.shape) parts.push(chars.shape.toLowerCase());
  if (chars.size) parts.push(chars.size.toLowerCase());
  // SPLSCORE 1 means "not scored"; 2+ means the tablet is scored.
  if (chars.score != null && chars.score >= 2) parts.push('scored');

  let sentence = parts.join(', ');
  if (chars.imprint) {
    const imprint = chars.imprint.replace(/;/g, ' ').replace(/\s+/g, ' ').trim();
    if (imprint) sentence = sentence ? `${sentence}, imprinted with “${imprint}”` : `imprinted with “${imprint}”`;
  }
  if (!sentence) return null;
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

/** How many of a drug's SPL labels to check for pill characteristics before giving up. */
const DAILYMED_MAX_SETIDS = 3;

/**
 * DailyMed fallback for physical appearance ONLY. Best-effort, all inside one
 * timeout budget: resolve the drug to its SPL labels, then read each in turn
 * until one carries structured pill characteristics. A common generic has many
 * labelers and the first is often an injection/solution or a label without pill
 * data (furosemide does this), so checking only the first setid misses drugs
 * that DailyMed actually describes — hence up to DAILYMED_MAX_SETIDS attempts.
 * A failure returns null — appearance simply stays unset, exactly as when
 * openFDA had no `description`. Never called on a voice turn (enrollment-time
 * gather + cache, like the openFDA fetch).
 */
export async function fetchDailyMedAppearance(query: string): Promise<string | null> {
  if (!isDailyMedAppearanceEnabled()) return null;
  const term = query.replace(/"/g, '').trim();
  if (!term) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const listUrl = `${DAILYMED_SPLS_URL}?drug_name=${encodeURIComponent(term)}&pagesize=${DAILYMED_MAX_SETIDS}`;
    const listRes = await fetch(listUrl, { signal: controller.signal });
    if (!listRes.ok) return null;
    const listJson = (await listRes.json()) as { data?: Array<{ setid?: string }> };
    const setids = (listJson.data ?? [])
      .map((d) => d?.setid)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .slice(0, DAILYMED_MAX_SETIDS);
    if (setids.length === 0) return null;

    for (const setid of setids) {
      const xmlRes = await fetch(dailyMedSplXmlUrl(setid), { signal: controller.signal });
      if (!xmlRes.ok) continue;
      const xml = await xmlRes.text();
      const appearance = composeAppearanceFromCharacteristics(parseSplCharacteristics(xml));
      if (appearance) return trimField(appearance);
    }
    return null;
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      logger.warn('DailyMed appearance fetch timed out', { query });
    } else {
      logger.warn('DailyMed appearance fetch failed', { query, error: (error as Error)?.message });
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const LAY_SIMPLIFY_PROMPT =
  'You rewrite US FDA drug-label text into short, plain language for a heart-failure ' +
  'patient with limited health literacy. For each field write at most 1-2 simple ' +
  'sentences a patient would understand. Rules: NO dosing numbers, NO instructions to ' +
  'start/stop/change anything, no medical jargon, no statistics. For side effects, name ' +
  'only the few most common ones in lay terms. If a field is empty or not applicable, ' +
  'return null for it. Respond with a JSON object with exactly these keys: purpose, ' +
  'howItWorks, commonSideEffects, safetyPregnancy, safetyNursing, safetyPopulations.';

export interface LaySummary {
  purpose: string | null;
  howItWorks: string | null;
  commonSideEffects: string | null;
  safetyPregnancy: string | null;
  safetyNursing: string | null;
  safetyPopulations: string | null;
}

/**
 * Rewrite the trimmed FDA fields into plain, non-directive language ONCE at
 * ingestion, so Heather never reads clinician SPL text verbatim. Best-effort:
 * on any failure (no LLM configured, timeout, bad JSON) returns null and the
 * caller falls back to the trimmed label text.
 */
export async function laySimplifyMedicine(
  displayName: string,
  extract: OpenFdaExtract
): Promise<LaySummary | null> {
  const hasContent = [
    extract.purpose,
    extract.howItWorks,
    extract.commonSideEffects,
    extract.safetyPregnancy,
    extract.safetyNursing,
    extract.safetyPopulations,
  ].some(Boolean);
  if (!hasContent) return null;

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null; // No LLM configured — fall back to trimmed label text.

  try {
    const { model, reasoningEffort } = resolveLlmModel('medicine_summary');
    // chat() picks the provider (text-llm-provider.ts); on OpenAI it sends what
    // this site sent before (temperature 0 below GPT-5, effort only on GPT-5).
    const client = new OpenAIClient(apiKey, model);
    const response = await client.chat({
      feature: 'medicine_summary',
      maxTokens: 700,
      temperature: 0,
      reasoningEffort,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: LAY_SIMPLIFY_PROMPT },
        { role: 'user', content: JSON.stringify({ medicine: displayName, ...extract }) },
      ],
    });
    const content = response.message.content;
    if (!content) return null;
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? trimField(v) : null);
    return {
      purpose: str(parsed.purpose),
      howItWorks: str(parsed.howItWorks),
      commonSideEffects: str(parsed.commonSideEffects),
      safetyPregnancy: str(parsed.safetyPregnancy),
      safetyNursing: str(parsed.safetyNursing),
      safetyPopulations: str(parsed.safetyPopulations),
    };
  } catch (error) {
    logger.warn('Lay-simplification failed; storing trimmed label text instead', {
      medicine: displayName,
      error: (error as Error)?.message,
    });
    return null;
  }
}

function isFresh(row: MedicineReference | undefined): boolean {
  if (!row) return false;
  const ageMs = Date.now() - new Date(row.fetchedAt).getTime();
  // A recorded not_found/error is remembered so we do not re-hammer openFDA, but
  // it MUST expire. These rows used to be permanent: a single openFDA timeout
  // during one patient's enrollment blinded Heather to that drug for every
  // patient, forever. A failure is retried after a short cooldown instead.
  if (row.fetchStatus !== 'ok') {
    return ageMs < RETRY_FAILED_AFTER_HOURS * 60 * 60 * 1000;
  }
  return ageMs < REFRESH_AFTER_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Ensure one drug is cached. Skips the network entirely when a fresh row (ok,
 * not_found, or error) already exists. Returns the normalized key handled.
 */
export async function gatherMedicineByName(medicationName: string, opts: MedicineLaneOptions = {}): Promise<string | null> {
  if (paperFactsLookupOn(opts)) {
    const canonical = canonicalMedicineKey(medicationName);
    if (!canonical) return null;
    await gatherCanonicalMedicine(canonical, medicationName);
    return canonical;
  }

  const normalized = normalizeIngredient(medicationName);
  if (!normalized) return null;

  const existing = await medicineReferenceRepository.findByNormalizedName(normalized);
  if (isFresh(existing)) return normalized;

  await fetchAndStoreMedicine(normalized, [normalized]);
  return normalized;
}

/**
 * PAPER_FACTS (section 3.9 item 4): ensure one drug is cached under its
 * canonical key. No network when the canonical row is fresh (ok, not_found or
 * error), or when a fresh `ok` row exists under a legacy spelling of it ("a/b",
 * "a-b"), which the lookup already finds.
 */
async function gatherCanonicalMedicine(canonical: string, name: string): Promise<'cached' | 'fetched'> {
  const existing = await medicineReferenceRepository.findByNormalizedNames(canonicalKeyForms(canonical));
  const fresh = existing.some(
    (row) => isFresh(row) && (row.normalizedName === canonical || row.fetchStatus === 'ok')
  );
  if (fresh) return 'cached';
  await fetchAndStoreMedicine(canonical, openFdaQueriesFor(canonical, name));
  return 'fetched';
}

/**
 * Fetch one drug's label and store it under `normalized`. openFDA is asked with
 * each query in turn until one is not `not_found` (one query today; a
 * combination tries more when PAPER_FACTS is on). An `error` stops the list.
 */
async function fetchAndStoreMedicine(normalized: string, queries: string[]): Promise<void> {
  let result: Awaited<ReturnType<typeof fetchOpenFdaLabel>> = { status: 'not_found' };
  let hitQuery = normalized;
  for (const query of queries) {
    hitQuery = query;
    result = await fetchOpenFdaLabel(query);
    if (result.status !== 'not_found') break;
  }
  if (result.status !== 'ok') {
    await medicineReferenceRepository.upsert({
      normalizedName: normalized,
      source: 'openfda',
      fetchStatus: result.status,
    });
    return;
  }

  const d = result.data;
  // openFDA's label `description` frequently omits color/shape/imprint. When it
  // does, fall back to DailyMed's structured SPL physical characteristics so the
  // "what does my pill look like" answer is populated more often. Best-effort:
  // any failure just leaves appearance as openFDA gave it (usually null).
  let appearance = d.appearance;
  let appearanceSource: 'openfda' | 'dailymed' | null = appearance ? 'openfda' : null;
  if (!appearance) {
    const fromDailyMed = await fetchDailyMedAppearance(hitQuery);
    if (fromDailyMed) {
      appearance = fromDailyMed;
      appearanceSource = 'dailymed';
    }
  }

  // Lay-simplify once at ingestion; fall back to the trimmed label text if the
  // LLM is unavailable or fails, so a row is always stored.
  const lay = await laySimplifyMedicine(d.displayName ?? normalized, d);
  // ALL-OR-NOTHING, deliberately. The fallback used to be per field
  // (`lay?.purpose ?? d.purpose`), but the simplify prompt returns null for a
  // field it has nothing to say about — so any nulled field silently fell back
  // to raw SPL label prose, clinician-register text truncated at 600 chars, on a
  // patient-facing path. If the lay pass succeeded we store only its output; if
  // it failed entirely we store the label text (never read aloud unsimplified,
  // because `formatMedicineToolResult` prefers the curated lay table).
  const laySucceeded = lay != null;
  await medicineReferenceRepository.upsert({
    normalizedName: normalized,
    displayName: d.displayName,
    source: 'openfda',
    fdaGenericName: d.fdaGenericName,
    fdaBrandName: d.fdaBrandName,
    purpose: laySucceeded ? lay.purpose : d.purpose,
    howItWorks: laySucceeded ? lay.howItWorks : d.howItWorks,
    commonSideEffects: laySucceeded ? lay.commonSideEffects : d.commonSideEffects,
    safetyPregnancy: laySucceeded ? lay.safetyPregnancy : d.safetyPregnancy,
    safetyNursing: laySucceeded ? lay.safetyNursing : d.safetyNursing,
    safetyPopulations: laySucceeded ? lay.safetyPopulations : d.safetyPopulations,
    // Appearance is factual label text (color/shape/imprint), not clinical prose,
    // so it sits outside the all-or-nothing lay-simplify swap above — the lay pass
    // has no appearance field to return. Sourced from openFDA's `description`, or
    // DailyMed's structured characteristics when openFDA had none.
    appearance,
    // Keep the original FDA extract (and the lay pass) for audit / re-shaping.
    raw: { fda: d, lay: lay ?? undefined, appearanceSource } as unknown as Record<string, unknown>,
    fetchStatus: 'ok',
  });
}

/**
 * Gather FDA data for every medicine a patient is on. Drug names come from the
 * medications table AND the discharge case context, unioned and deduped by
 * normalized key — so it is robust to running before the discharge med sync has
 * finished writing rows. Sequential to stay well under openFDA's rate limit;
 * cache hits are free.
 */
export async function gatherMedicineReferenceForPatient(patientId: string): Promise<void> {
  if (!isFeatureEnabled('FEATURE_MEDICINE_REFERENCE')) return;

  const patient = await patientRepository.findById(patientId);
  if (!patient) return;

  const caseContextLines = dischargeMedicationsFromCaseContext(patient.caseContext);
  const rowNames: string[] = [];
  try {
    const rows = await medicationRepository.findByPatientId(patientId, false);
    for (const row of rows) if (row.medicationName) rowNames.push(row.medicationName);
  } catch (error) {
    logger.warn('Could not load medications table for FDA gather', {
      patientId,
      error: (error as Error)?.message,
    });
  }

  // Dedupe by key so brand/generic variants of the same drug fetch once.
  // PAPER_FACTS off: today's keys of the raw lines; on: parsed names, canonical keys.
  // Program decision W3-5: the canonical keys for ED patients only; heart failure
  // patients gather exactly as on origin/main.
  const lane = medicineLaneForPatient(patient);
  const entries = medicineGatherInput({ caseContextLines, rowNames }, process.env, { lane });
  if (entries.length === 0) return;

  let fetched = 0;
  let cached = 0;
  if (!paperFactsLookupOn({ lane })) {
    for (const { key, name } of entries) {
      const before = await medicineReferenceRepository.findByNormalizedName(key);
      if (isFresh(before)) {
        cached += 1;
        continue;
      }
      await gatherMedicineByName(name);
      fetched += 1;
    }
  } else {
    for (const { key, name } of entries) {
      if ((await gatherCanonicalMedicine(key, name)) === 'cached') cached += 1;
      else fetched += 1;
    }
  }
  logger.info('Gathered FDA medicine reference for patient', {
    patientId,
    drugs: entries.length,
    fetched,
    cached,
  });
}

/**
 * Fire-and-forget wrapper for the enrollment path. Enrollment must never fail
 * or block because the FDA gather did — it is recoverable on the next save.
 */
export function gatherMedicineReferenceBestEffort(patientId: string): void {
  void gatherMedicineReferenceForPatient(patientId).catch((error) => {
    logger.error('FDA medicine reference gather failed', error, { patientId });
  });
}

/**
 * PAPER_FACTS (section 3.9 item 4): fire-and-forget gather for the medicine
 * names a paper-facts read kept (each a printed `name`, never a raw page line),
 * called after the chart write at scan attach and in the upload route, so the
 * first lookup after enrollment finds rows. The same FEATURE_MEDICINE_REFERENCE
 * check and row writer as the patient gather; rows go under the canonical key.
 * Never throws, never blocks the caller. Logs counts only, never a name.
 */
export function gatherMedicineReferenceForNames(names: string[], opts: MedicineLaneOptions = {}): void {
  // Program decision W3-5: ED patients only (heart failure keeps today's gather).
  if (!isFeatureEnabled('FEATURE_MEDICINE_REFERENCE') || !paperFactsLookupOn(opts)) return;
  const byKey = new Map<string, string>();
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== 'string' || !name.trim()) continue;
    const key = canonicalMedicineKey(name);
    if (key && !byKey.has(key)) byKey.set(key, name.trim());
  }
  if (byKey.size === 0) return;
  void (async () => {
    let fetched = 0;
    let cached = 0;
    for (const [key, name] of byKey) {
      if ((await gatherCanonicalMedicine(key, name)) === 'cached') cached += 1;
      else fetched += 1;
    }
    logger.info('Gathered medicine reference for paper medicines', {
      callflowEvent: 'paper_facts.medicine_gather',
      drugs: byKey.size,
      fetched,
      cached,
    });
  })().catch((error: unknown) => {
    logger.warn('Medicine reference gather for paper medicines failed', {
      callflowEvent: 'paper_facts.medicine_gather_failed',
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  });
}

/**
 * Read-only lookup for a caller (e.g. a future Heather tool). Normalizes the
 * name and returns the cached row, or undefined. Never touches the network.
 * PAPER_FACTS on (section 3.9 item 3): every key of `medicineLookupKeys` in one
 * query, and the first `ok` row in key order wins.
 */
export async function lookupMedicineReference(
  medicationName: string,
  opts: MedicineLaneOptions = {}
): Promise<MedicineReference | undefined> {
  if (paperFactsLookupOn(opts)) {
    const keys = medicineLookupKeys(medicationName, process.env, opts);
    if (keys.length === 0) return undefined;
    const rows = await medicineReferenceRepository.findByNormalizedNames(keys);
    for (const key of keys) {
      const row = rows.find((candidate) => candidate.normalizedName === key && candidate.fetchStatus === 'ok');
      if (row) return row;
    }
    return undefined;
  }
  const normalized = normalizeIngredient(medicationName);
  if (!normalized) return undefined;
  const row = await medicineReferenceRepository.findByNormalizedName(normalized);
  return row && row.fetchStatus === 'ok' ? row : undefined;
}

/**
 * Compact, model-facing result for the `lookup_medicine` voice tool. Returns
 * only the plain-language fields Heather should draw on, plus a standing
 * reminder that this is general education — dosing and changes stay with the
 * care team. `found: false` tells her to name the drug plainly rather than
 * invent an explanation (an unknown drug is not a licence to guess).
 */
export type MedicineToolResult =
  | {
      found: true;
      medicine: string;
      purpose: string | null;
      howItWorks: string | null;
      commonSideEffects: string | null;
      safety: { pregnancy: string | null; nursing: string | null; specialPopulations: string | null };
      /**
       * What the pill looks like, when the label says. null = not on file, and
       * `appearanceGuidance` then tells Heather to send the patient to the bottle
       * label or pharmacist instead of guessing.
       */
      appearance: string | null;
      appearanceGuidance: string;
      guidance: string;
      /** PAPER_FACTS on only (section 3.9 item 2): general other names, at most 3. */
      otherNames?: string[];
    }
  | {
      found: false;
      medicine: string;
      guidance: string;
      /** PAPER_FACTS on, and the name's canonical key is a generic with known brands. */
      otherNames?: string[];
    };

/** The sentence a result with other names gets after its guidance (section 3.9 item 2). */
export const OTHER_NAMES_GUIDANCE = "Other names are general. The patient's papers or bottle say which one they have.";

/** At most this many other names on a lookup result. */
const MAX_OTHER_NAMES = 3;

/** Title-cased, unique (ignoring case), at most MAX_OTHER_NAMES. */
function capOtherNames(names: string[]): string[] {
  const out: string[] = [];
  for (const raw of names) {
    const name = titleCaseMedicineName(raw);
    if (!name || out.some((existing) => existing.toLowerCase() === name.toLowerCase())) continue;
    out.push(name);
    if (out.length >= MAX_OTHER_NAMES) break;
  }
  return out;
}

/**
 * Other names for a found row: the brands that map to its generic in
 * BRAND_TO_GENERIC, then the row's FDA brand name when it is not the generic
 * itself. The generic is the canonical key of the row's key, or of its FDA
 * generic name when that one has brands.
 */
function otherNamesForRow(row: MedicineReference): string[] {
  const generics = uniqueKeys([
    canonicalMedicineKey(row.normalizedName ?? ''),
    canonicalMedicineKey(row.fdaGenericName ?? ''),
  ]);
  const brands: string[] = [];
  for (const generic of generics) brands.push(...brandNamesForGeneric(generic));
  const fdaBrand = typeof row.fdaBrandName === 'string' ? row.fdaBrandName.trim() : '';
  if (fdaBrand && !generics.includes(medicineNameKey(fdaBrand))) brands.push(fdaBrand);
  return capOtherNames(brands);
}

/**
 * Pure shaper for the `lookup_medicine` tool result — takes a cached row (or
 * undefined) and returns the compact, model-facing payload. Split out from the
 * DB read so it is unit-testable without a database (the read path is exercised
 * in the Test Lab).
 *
 * PAPER_FACTS on (section 3.9 item 2): a found result also carries `otherNames`
 * (right after `medicine`, which keeps its exact format) and one more sentence
 * of guidance; a not-found result carries them too when the name's canonical key
 * is a generic with known brands. PAPER_FACTS off: exactly today's result.
 */
export function formatMedicineToolResult(
  medicationName: string,
  row: MedicineReference | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts: MedicineLaneOptions = {}
): MedicineToolResult {
  const result = formatMedicineToolResultBase(medicationName, row);
  if (!paperFactsLookupOn(opts, env)) return result;
  if (result.found && row) {
    const { found, medicine, ...rest } = result;
    return {
      found,
      medicine,
      otherNames: otherNamesForRow(row),
      ...rest,
      guidance: `${result.guidance} ${OTHER_NAMES_GUIDANCE}`,
    };
  }
  const otherNames = capOtherNames(brandNamesForGeneric(canonicalMedicineKey(medicationName)));
  if (otherNames.length === 0) return result;
  return {
    found: false,
    medicine: result.medicine,
    otherNames,
    guidance: `${result.guidance} ${OTHER_NAMES_GUIDANCE}`,
  };
}

/** Today's result (origin/main), unchanged. */
function formatMedicineToolResultBase(
  medicationName: string,
  row: MedicineReference | undefined
): MedicineToolResult {
  if (!row) {
    return {
      found: false,
      medicine: medicationName,
      guidance:
        'No reference on file for this medicine. Do not invent what it is for, and do not guess what the pill looks like — name it plainly and, if the patient wants specifics, tell them their care team or pharmacist is the best source.',
    };
  }
  // Reconcile the two sources of lay language, curated side winning. The FDA
  // display name is the generic in clinical register — "FUROSEMIDE" — which is
  // exactly the wording clinical review rejected. Where MED_LAY_TERMS knows the
  // drug, Heather says "your water pill" and states the curated purpose; the FDA
  // text only fills gaps the curated table does not cover.
  const curated = getMedicationLayTerm(row.normalizedName || medicationName);
  const fdaName = row.displayName || row.normalizedName;
  return {
    found: true,
    medicine: curated ? `${curated.lay} (${fdaName.toLowerCase()})` : fdaName,
    purpose: curated ? curated.purpose : row.purpose,
    howItWorks: row.howItWorks,
    commonSideEffects: row.commonSideEffects,
    safety: {
      pregnancy: row.safetyPregnancy,
      nursing: row.safetyNursing,
      specialPopulations: row.safetyPopulations,
    },
    appearance: row.appearance ?? null,
    // Appearance varies by manufacturer even for the same drug, so the label's
    // description is a hint, never an identification. Both branches end at the
    // patient's own bottle.
    appearanceGuidance: row.appearance
      ? 'If they ask which pill this is, you may describe it in plain words — but say it is usually that colour/shape and tell them to check the label on their own bottle, since pills differ by manufacturer. Never confirm a pill\'s identity from appearance alone.'
      : 'No appearance on file for this medicine. Do NOT guess a colour, shape, or marking. Say you do not have what it looks like on file and point them to the name on the bottle label or their pharmacist.',
    guidance:
      'General education only — say it in plain, lay language, keep it brief, and never give dosing or tell the patient to start, stop, or change anything. Defer all specifics to their care team or pharmacist.',
  };
}

/**
 * The `lookup_medicine` result. With no options (heart failure and every caller
 * that does not say `lane: 'ed'`) exactly origin/main: one key, no other names.
 */
export async function lookupMedicineForTool(medicationName: string, opts: MedicineLaneOptions = {}): Promise<MedicineToolResult> {
  const row = await lookupMedicineReference(medicationName, opts);
  return formatMedicineToolResult(medicationName, row, process.env, opts);
}
