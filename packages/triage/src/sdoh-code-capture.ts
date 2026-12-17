/**
 * SDOH code bank — the pure half (FEATURE_SDOH_CODE_CAPTURE, off by default).
 *
 * During routine check-ins patients say things like "I don't have a ride
 * Tuesday" or "I've been cutting my pills in half until payday". This module
 * turns those moments into SUGGESTED ICD-10-CM Z-codes with copy-paste
 * documentation for the care team, and nothing more:
 *
 *   transcript ──► reasoning model proposes candidates from a CLOSED catalog
 *              ──► deterministic cross-check against the coding rules
 *              ──► suggestion (status 'suggested') in the code bank
 *              ──► a named care-team member accepts or dismisses it
 *
 * The model can only name codes in `clinical/sdoh_code_catalog.v1.json`, and
 * every candidate must quote the patient verbatim from a patient turn of THIS
 * conversation. The cross-check applies `clinical/sdoh_coding_rules.v1.json`
 * (self-report needs a human sign-off, exclusive groups, underdosing pairing,
 * code-set release vs date of service). No code is ever final without a
 * reviewer; nothing here touches a claim.
 *
 * Pure: no DB, no network, no clock (callers pass dates). The runner
 * (`sdoh-code-capture-runner.ts`) owns every side effect.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const SDOH_CODE_CAPTURE_CONFIG_VERSION = 'sdoh-code-capture-v1';
/** Candidates below this model confidence are logged on the run, never suggested. */
export const SDOH_MIN_CONFIDENCE = 0.6;
/** A quote shorter than this cannot carry a code on its own. */
const MIN_QUOTE_CHARS = 8;

const REPO_ROOT = resolve(__dirname, '../../..');
export const SDOH_CATALOG_PATH = resolve(REPO_ROOT, 'clinical/sdoh_code_catalog.v1.json');
export const SDOH_RULES_PATH = resolve(REPO_ROOT, 'clinical/sdoh_coding_rules.v1.json');

// ── Types ────────────────────────────────────────────────────────────────────

export type SdohCatalogCode = {
  code: string;
  title: string;
  domain: string;
  exclusiveGroup: string | null;
  captureWhen: string;
  notWhen: string;
  summary: string;
  pairing?: string;
  rules: string[];
  reviewedBy: string | null;
};

export type SdohCatalog = {
  version: string;
  status: string;
  codeSet: { name: string; release: string; effectiveFrom: string; effectiveTo: string; verifiedHow: string };
  codes: SdohCatalogCode[];
};

export type SdohRule = {
  id: string;
  source: string;
  paraphrase: string;
  howApplied: string;
  check: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
};

export type SdohRules = { version: string; status: string; rules: SdohRule[] };

export type SdohTurn = { role: string; content: string };

/** What the reasoning model returns per candidate (before any check). */
export type SdohModelCandidate = {
  code: string;
  turnIndex: number;
  quote: string;
  rationale: string;
  confidence: number;
};

export type SdohCheckResult = { id: string; outcome: 'pass' | 'warn' | 'fail'; detail: string };

export type SdohSuggestion = {
  code: string;
  title: string;
  domain: string;
  summary: string;
  pairing: string | null;
  confidence: number;
  rationale: string;
  evidence: { turnIndex: number; quote: string };
  checks: SdohCheckResult[];
  ruleIds: string[];
};

export type SdohRejection = {
  code: string;
  quote: string;
  reason: string;
  checks: SdohCheckResult[];
};

export type SdohCrossCheckResult = { suggestions: SdohSuggestion[]; rejected: SdohRejection[] };

// ── Catalog + rules ──────────────────────────────────────────────────────────

const CODE_RE = /^Z\d{2}\.[0-9A-Z]{1,4}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Throws on a malformed catalog so a bad edit fails at load, not mid-call. */
export function validateSdohCatalog(raw: unknown, rules: SdohRules): SdohCatalog {
  const cat = raw as SdohCatalog;
  if (!cat || typeof cat.version !== 'string' || !Array.isArray(cat.codes)) {
    throw new Error('SDOH catalog: missing version or codes');
  }
  const cs = cat.codeSet;
  if (!cs || !DATE_RE.test(cs.effectiveFrom) || !DATE_RE.test(cs.effectiveTo) || !cs.release) {
    throw new Error('SDOH catalog: codeSet needs release + effectiveFrom/effectiveTo (YYYY-MM-DD)');
  }
  const ruleIds = new Set(rules.rules.map((r) => r.id));
  const seen = new Set<string>();
  for (const row of cat.codes) {
    if (!CODE_RE.test(row.code)) throw new Error(`SDOH catalog: bad code ${row.code}`);
    if (seen.has(row.code)) throw new Error(`SDOH catalog: duplicate code ${row.code}`);
    seen.add(row.code);
    for (const field of ['title', 'domain', 'captureWhen', 'notWhen', 'summary'] as const) {
      if (typeof row[field] !== 'string' || !row[field].trim()) {
        throw new Error(`SDOH catalog: ${row.code} missing ${field}`);
      }
    }
    if (!Array.isArray(row.rules) || row.rules.length === 0) {
      throw new Error(`SDOH catalog: ${row.code} cites no rule`);
    }
    for (const id of row.rules) {
      if (!ruleIds.has(id)) throw new Error(`SDOH catalog: ${row.code} cites unknown rule ${id}`);
    }
    if (!row.rules.includes('icd_sdoh_sources')) {
      throw new Error(`SDOH catalog: ${row.code} must cite icd_sdoh_sources (self-report sign-off)`);
    }
  }
  return cat;
}

let cached: { catalog: SdohCatalog; rules: SdohRules } | null = null;

export function loadSdohCodeBank(paths: { catalog?: string; rules?: string } = {}): { catalog: SdohCatalog; rules: SdohRules } {
  if (cached && !paths.catalog && !paths.rules) return cached;
  const rules = JSON.parse(readFileSync(paths.rules ?? SDOH_RULES_PATH, 'utf8')) as SdohRules;
  if (!rules || !Array.isArray(rules.rules)) throw new Error('SDOH rules: missing rules array');
  const catalog = validateSdohCatalog(JSON.parse(readFileSync(paths.catalog ?? SDOH_CATALOG_PATH, 'utf8')), rules);
  const loaded = { catalog, rules };
  if (!paths.catalog && !paths.rules) cached = loaded;
  return loaded;
}

// ── Reasoning-model prompt ───────────────────────────────────────────────────

/**
 * The prompt for the reasoning model. The catalog is the whole vocabulary: the
 * model is told it may only return listed codes and must quote a numbered
 * patient turn verbatim. Heather's turns are shown for context but labelled so
 * the model knows they are never evidence.
 */
export function renderSdohCapturePrompt(turns: SdohTurn[], catalog: SdohCatalog): string {
  const catalogLines = catalog.codes
    .map((c) => `- ${c.code} (${c.title}). USE WHEN: ${c.captureWhen} NOT WHEN: ${c.notWhen}${c.exclusiveGroup ? ` [group: ${c.exclusiveGroup}]` : ''}`)
    .join('\n');
  const transcript = turns
    .map((t, i) => `[${i}] ${t.role === 'user' ? 'PATIENT' : t.role === 'assistant' ? 'HEATHER (never evidence)' : t.role.toUpperCase()}: ${t.content.replace(/\s+/g, ' ').trim()}`)
    .join('\n');

  return `You review a follow-up conversation between a patient and Heather, an automated care assistant, to find social determinants of health (SDOH) the patient disclosed that a care team could document with an ICD-10-CM Z-code.

RULES
1. You may ONLY return codes from the catalog below. If nothing fits, return an empty list.
2. Every candidate must be supported by something the PATIENT said in THIS conversation. Give the turn number and copy the supporting words EXACTLY as written in that turn (a contiguous span, at least a few words).
3. Heather's words are never evidence. A patient agreeing with Heather ("yes") is evidence only if the turn itself states the problem.
4. Do not code denials ("no, my daughter drives me"), hypotheticals, problems of other people, or problems the patient says are already solved.
5. Pick the most specific code the patient's words support. From one [group] return at most one code.
6. confidence = how clearly the patient's own words meet USE WHEN (0 to 1). Be conservative.

CATALOG (${catalog.version}, ${catalog.codeSet.name} ${catalog.codeSet.release})
${catalogLines}

CONVERSATION
${transcript}

Return JSON only:
{"candidates":[{"code":"Z59.82","turnIndex":3,"quote":"exact words from turn 3","rationale":"one sentence","confidence":0.0}],"noted_not_coded":[{"signal":"short","reason":"short"}]}`;
}

/** Tolerant parse of the model's JSON; anything malformed is dropped, not thrown. */
export function parseSdohModelOutput(content: string): SdohModelCandidate[] {
  let parsed: unknown;
  try {
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    parsed = JSON.parse(start >= 0 && end > start ? content.slice(start, end + 1) : content);
  } catch {
    return [];
  }
  const list = (parsed as { candidates?: unknown })?.candidates;
  if (!Array.isArray(list)) return [];
  const out: SdohModelCandidate[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    const code = typeof c.code === 'string' ? c.code.trim().toUpperCase() : '';
    const turnIndex = typeof c.turnIndex === 'number' ? c.turnIndex : Number(c.turnIndex);
    const quote = typeof c.quote === 'string' ? c.quote : '';
    const confidence = typeof c.confidence === 'number' ? c.confidence : Number(c.confidence);
    if (!code || !Number.isInteger(turnIndex) || !quote) continue;
    out.push({
      code,
      turnIndex,
      quote,
      rationale: typeof c.rationale === 'string' ? c.rationale.slice(0, 400) : '',
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    });
  }
  return out;
}

// ── Deterministic cross-check ────────────────────────────────────────────────

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’‛`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Is `dateOfService` (YYYY-MM-DD) inside the catalog's verified code-set release? */
export function codeSetCoversDate(catalog: SdohCatalog, dateOfService: string): boolean {
  return dateOfService >= catalog.codeSet.effectiveFrom && dateOfService <= catalog.codeSet.effectiveTo;
}

/**
 * Applies the coding rules to the model's candidates. A `fail` rejects the
 * candidate (logged on the run for evaluation); a `warn` travels with the
 * suggestion and is shown on its card.
 */
export function crossCheckSdohCandidates(params: {
  candidates: SdohModelCandidate[];
  turns: SdohTurn[];
  catalog: SdohCatalog;
  dateOfService: string;
  minConfidence?: number;
}): SdohCrossCheckResult {
  const { candidates, turns, catalog, dateOfService } = params;
  const minConfidence = params.minConfidence ?? SDOH_MIN_CONFIDENCE;
  const byCode = new Map(catalog.codes.map((c) => [c.code, c]));
  const coveredByCodeSet = codeSetCoversDate(catalog, dateOfService);

  const passed: SdohSuggestion[] = [];
  const rejected: SdohRejection[] = [];

  for (const cand of candidates) {
    const checks: SdohCheckResult[] = [];
    const row = byCode.get(cand.code);
    checks.push(
      row
        ? { id: 'code_in_catalog', outcome: 'pass', detail: `${cand.code} is in ${catalog.version}` }
        : { id: 'code_in_catalog', outcome: 'fail', detail: `${cand.code} is not in the catalog` }
    );

    const turn = turns[cand.turnIndex];
    const isPatientTurn = Boolean(turn) && turn.role === 'user';
    checks.push(
      isPatientTurn
        ? { id: 'evidence_patient_turn', outcome: 'pass', detail: `turn ${cand.turnIndex} is the patient` }
        : { id: 'evidence_patient_turn', outcome: 'fail', detail: turn ? `turn ${cand.turnIndex} is ${turn.role}, not the patient` : `turn ${cand.turnIndex} does not exist` }
    );

    const normQuote = normalizeForMatch(cand.quote);
    const verbatim = isPatientTurn && normQuote.length >= MIN_QUOTE_CHARS && normalizeForMatch(turn.content).includes(normQuote);
    checks.push(
      verbatim
        ? { id: 'quote_verbatim', outcome: 'pass', detail: 'quote appears in the patient turn' }
        : { id: 'quote_verbatim', outcome: 'fail', detail: normQuote.length < MIN_QUOTE_CHARS ? 'quote too short to carry a code' : 'quote not found verbatim in the patient turn' }
    );

    checks.push(
      cand.confidence >= minConfidence
        ? { id: 'confidence', outcome: 'pass', detail: `${cand.confidence.toFixed(2)} ≥ ${minConfidence}` }
        : { id: 'confidence', outcome: 'fail', detail: `${cand.confidence.toFixed(2)} < ${minConfidence}` }
    );

    const failed = checks.find((c) => c.outcome === 'fail');
    if (failed || !row) {
      rejected.push({ code: cand.code, quote: cand.quote.slice(0, 200), reason: failed?.id ?? 'code_in_catalog', checks });
      continue;
    }

    // Warnings: travel with the suggestion.
    checks.push({
      id: 'human_signoff_required',
      outcome: 'warn',
      detail: 'Patient self-report via automated check-in: a clinician or care-team member must review and incorporate it into the record.',
    });
    checks.push(
      coveredByCodeSet
        ? { id: 'code_set_current', outcome: 'pass', detail: `${catalog.codeSet.name} ${catalog.codeSet.release} covers ${dateOfService}` }
        : { id: 'code_set_current', outcome: 'warn', detail: `Code set not verified for ${dateOfService}: catalog was verified against ${catalog.codeSet.release} (${catalog.codeSet.effectiveFrom} to ${catalog.codeSet.effectiveTo}).` }
    );
    if (row.pairing) checks.push({ id: 'pairing_required', outcome: 'warn', detail: row.pairing });
    if (!row.reviewedBy) checks.push({ id: 'catalog_row_unreviewed', outcome: 'warn', detail: 'Catalog row not yet signed by a certified coder.' });

    passed.push({
      code: row.code,
      title: row.title,
      domain: row.domain,
      summary: row.summary,
      pairing: row.pairing ?? null,
      confidence: cand.confidence,
      rationale: cand.rationale,
      evidence: { turnIndex: cand.turnIndex, quote: cand.quote.trim() },
      checks,
      ruleIds: row.rules,
    });
  }

  // One suggestion per code (keep the most confident), then one per exclusive group.
  const bestByCode = new Map<string, SdohSuggestion>();
  for (const s of passed) {
    const prev = bestByCode.get(s.code);
    if (!prev || s.confidence > prev.confidence) bestByCode.set(s.code, s);
  }
  const bestByGroup = new Map<string, SdohSuggestion>();
  const suggestions: SdohSuggestion[] = [];
  for (const s of [...bestByCode.values()].sort((a, b) => b.confidence - a.confidence || a.code.localeCompare(b.code))) {
    const group = byCode.get(s.code)?.exclusiveGroup;
    if (group) {
      const winner = bestByGroup.get(group);
      if (winner) {
        rejected.push({
          code: s.code,
          quote: s.evidence.quote.slice(0, 200),
          reason: 'exclusive_group',
          checks: [...s.checks, { id: 'exclusive_group', outcome: 'fail', detail: `${winner.code} already suggested from group ${group}` }],
        });
        continue;
      }
      bestByGroup.set(group, s);
    }
    suggestions.push(s);
  }
  return { suggestions: suggestions.sort((a, b) => a.code.localeCompare(b.code)), rejected };
}

// ── Documentation (copy-paste) ───────────────────────────────────────────────

const CHANNEL_LABEL: Record<string, string> = {
  voice: 'automated follow-up phone call',
  sms: 'automated follow-up text conversation',
  web: 'automated follow-up web conversation',
};

function usDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-');
  return y && m && d ? `${m}/${d}/${y}` : isoDate;
}

export type SdohDocumentationInput = {
  code: string;
  title: string;
  summary: string;
  pairing: string | null;
  channel: string;
  dateOfService: string;
  quotes: string[];
  reviewer?: { name: string; at: string } | null;
};

/**
 * The text a care-team member pastes into the chart. Before review it carries a
 * blank reviewer line; after acceptance it names who reviewed and when.
 */
export function renderSdohDocumentation(input: SdohDocumentationInput): string {
  const channel = CHANNEL_LABEL[input.channel] ?? 'automated follow-up conversation';
  const quotes = input.quotes.slice(0, 3).map((q) => `"${q.replace(/\s+/g, ' ').trim()}"`).join('; ');
  const lines = [
    `SDOH (patient-reported, ${channel}, ${usDate(input.dateOfService)}): ${input.summary}`,
    `Patient stated: ${quotes}`,
    `ICD-10-CM: ${input.code} ${input.title}`,
  ];
  if (input.pairing) lines.push(`Coding note: ${input.pairing}`);
  lines.push(
    input.reviewer
      ? `Reviewed and confirmed with the patient-reported information by ${input.reviewer.name} on ${usDate(input.reviewer.at.slice(0, 10))}.`
      : 'Reviewed by: ____________________  Date: __________'
  );
  return lines.join('\n');
}

/** "Copy all accepted" for one patient: one block per code, blank line between. */
export function renderSdohDocumentationBundle(entries: SdohDocumentationInput[]): string {
  return entries.map(renderSdohDocumentation).join('\n\n');
}
