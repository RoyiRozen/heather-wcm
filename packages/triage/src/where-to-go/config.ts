/**
 * Where to go (WS-B): load and validate `clinical/ed_where_to_go.v1.json`.
 *
 * Fail-closed like the other clinical loaders, with one difference the plan
 * asks for: under a test runner an invalid file THROWS (so a bad edit fails CI
 * loudly); in production it returns null with one loud error log, and every
 * caller keeps today's wording (the resolver's `default`).
 *
 * The repo root is found the dist-safe way (same pattern as
 * `resolveEdKnowledgeRepoRoot`): from source this folder is four levels below
 * the root; from the compiled copy Railway runs (`dist/packages/...`) four
 * levels up is `dist/`, which has no `clinical/` folder, so step out once more.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLogger } from '../../../common/src/logger';
import {
  WHERE_TO_GO_CONDITION_IDS,
  WHERE_TO_GO_SCHEMA,
  WHERE_TO_GO_VERSION,
  type LocalizedText,
  type WhereToGoConditionId,
  type WhereToGoConfig,
  type WhereToGoRow,
  type WhereToGoSign,
} from './types';
import { foldText, keysMatchText, stemWord } from './match';

const logger = createLogger('where-to-go');

export function resolveWhereToGoRepoRoot(dir: string, exists: (path: string) => boolean = existsSync): string {
  const fromSource = resolve(dir, '../../../..');
  if (exists(resolve(fromSource, 'clinical/ed_where_to_go.v1.json'))) return fromSource;
  return resolve(fromSource, '..');
}

export const WHERE_TO_GO_PATH = resolve(resolveWhereToGoRepoRoot(__dirname), 'clinical/ed_where_to_go.v1.json');

const SOURCE_REF =
  /^(?:dele:[a-z_]+|brock:kb:edkb:[a-z_]+:[A-Za-z-]+:[a-z0-9-]+|brock:call:\d{4}-\d{2}-\d{2}|module:[a-z_0-9]+|zones:[a-z0-9-]+)$/;
/** The keyed-module fallback rows (a generic module's signs, not a condition of the patient's own). */
export const FALLBACK_ROW_IDS: ReadonlySet<string> = new Set([
  'abdominal_pain_normal_workup',
  'chest_pain_normal_workup',
  'infection_antibiotics',
]);
/** A sign that alone means call 911 says so in its own text (R3 P0-1). */
const CALL_911_MARK = { en: /\(call 911\)$/, es: /\(llame al 911\)$/ };
const CONDITION_IDS = new Set<string>(WHERE_TO_GO_CONDITION_IDS);
/** Patient-facing text never carries these (house rule and D3). */
const FORBIDDEN_TEXT = [/\u2014/, /\u2013/, /same-day recheck/i, /re-checked the same day/i, /be seen today/i];

export interface WhereToGoValidation {
  ok: boolean;
  errors: string[];
}

function checkText(errors: string[], where: string, value: unknown): void {
  const t = value as LocalizedText | undefined;
  if (!t || typeof t.en !== 'string' || !t.en.trim() || typeof t.es !== 'string' || !t.es.trim()) {
    errors.push(`${where}: needs non-empty en and es text`);
    return;
  }
  for (const pattern of FORBIDDEN_TEXT) {
    if (pattern.test(t.en) || pattern.test(t.es)) errors.push(`${where}: forbidden wording ${pattern}`);
  }
}

function checkKeyList(errors: string[], where: string, name: string, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0 || value.some((k) => typeof k !== 'string' || !k.trim())) {
    errors.push(`${where}: ${name} must be a non-empty list of non-empty strings`);
  }
}

function checkEntry(
  errors: string[],
  where: string,
  entry: {
    id?: unknown;
    text?: unknown;
    keys?: unknown;
    source?: unknown;
    say?: unknown;
    excludes?: unknown;
    requiresMedicine?: unknown;
  },
  ids: Set<string>,
  requireKeys: boolean
): void {
  if (typeof entry.id !== 'string' || !entry.id) errors.push(`${where}: missing id`);
  else if (ids.has(entry.id)) errors.push(`${where}: duplicate id ${entry.id}`);
  else ids.add(entry.id);
  checkText(errors, `${where}.text`, entry.text);
  if (entry.say !== undefined) checkText(errors, `${where}.say`, entry.say);
  if (!Array.isArray(entry.keys) || entry.keys.some((k) => typeof k !== 'string' || !k.trim())) {
    errors.push(`${where}: keys must be non-empty strings`);
  } else if (requireKeys && entry.keys.length === 0) {
    errors.push(`${where}: an ER sign needs at least one key`);
  }
  if (typeof entry.source !== 'string' || !SOURCE_REF.test(entry.source)) {
    errors.push(`${where}: source must be dele:<condition>, brock:kb:<entryId>, brock:call:<date>, module:<itemKey> or zones:<list>`);
  }
  checkKeyList(errors, where, 'excludes', entry.excludes);
  checkKeyList(errors, where, 'requiresMedicine', entry.requiresMedicine);
  if ((entry as { logistics?: unknown }).logistics !== undefined && typeof (entry as { logistics?: unknown }).logistics !== 'boolean') {
    errors.push(`${where}: logistics must be boolean`);
  }
  for (const list of [entry.keys, entry.excludes, entry.requiresMedicine]) {
    if (Array.isArray(list)) errors.push(...stemInconsistencies(where, list as unknown[]));
  }
}

/**
 * R1 final WTG-05: the stemmer must put a key word and its "-ing" form on one
 * stem ("bleed" and "bleeding"), both ways, or a key silently misses the
 * patient's words. One error per word that does not.
 */
export function stemInconsistencies(where: string, keys: readonly unknown[]): string[] {
  const out: string[] = [];
  const words = new Set(keys.flatMap((k) => (typeof k === 'string' ? foldText(k).match(/[a-z]+/g) ?? [] : [])));
  for (const w of words) {
    if (w.length > 5 && w.endsWith('ing')) {
      const base = w.slice(0, -3);
      if (![base, `${base}e`, base.slice(0, -1)].some((x) => stemWord(x) === stemWord(w))) {
        out.push(`${where}: key word "${w}" does not share a stem with its base`);
      }
    } else if (w.length >= 4 && !/(?:ed|s|ly|y)$/.test(w)) {
      const gerund = w.endsWith('e') && !w.endsWith('ee') ? `${w.slice(0, -1)}ing` : `${w}ing`;
      if (stemWord(gerund) !== stemWord(w)) out.push(`${where}: key word "${w}" does not share a stem with "${gerund}"`);
    }
  }
  return out;
}

/** A sign's 911 fields: a call911 sign is marked in its text; covers names universal signs. */
function checkSign(errors: string[], where: string, sign: WhereToGoSign, universalIds: ReadonlySet<string>, rowIs911: boolean): void {
  if (sign.call911 !== undefined && typeof sign.call911 !== 'boolean') errors.push(`${where} ${sign.id}: call911 must be boolean`);
  if (sign.call911 && !rowIs911 && sign.text && (!CALL_911_MARK.en.test(sign.text.en) || !CALL_911_MARK.es.test(sign.text.es))) {
    errors.push(`${where} ${sign.id}: a call911 sign ends its text with "(call 911)" / "(llame al 911)"`);
  }
  if (!sign.call911 && sign.text && (CALL_911_MARK.en.test(sign.text.en) || CALL_911_MARK.es.test(sign.text.es))) {
    errors.push(`${where} ${sign.id}: "(call 911)" in the text needs call911: true`);
  }
  if (sign.covers !== undefined) {
    if (!Array.isArray(sign.covers) || sign.covers.some((c) => !universalIds.has(c))) {
      errors.push(`${where} ${sign.id}: covers must name universal911 sign ids`);
    } else if (!sign.call911 && !rowIs911) {
      errors.push(`${where} ${sign.id}: only a 911 sign can cover a universal 911 sign`);
    }
  }
}

/** Does this office, doctor or expected entry answer these words (keys, then its excludes)? */
function entryMatchesText(entry: { keys: string[]; excludes?: string[] }, text: string): boolean {
  return keysMatchText(entry.keys, text) && !(entry.excludes && keysMatchText(entry.excludes, text));
}

/**
 * The ER column wins (6.2.1), checked both ways (R1-15):
 * 1. an office, regular-doctor or expected entry key, read as the patient's
 *    words, must not be matched by one of the same row's ER signs (or a
 *    universal 911 sign): those words would be read as that sign;
 * 2. an ER sign (its text and every key), read as the patient's words, must
 *    not be answered by an office, regular-doctor or expected entry (after the
 *    entry's `excludes`): "cough" must not answer "Coughing up blood".
 * Returns one error per overlap.
 */
export function findColumnOverlaps(row: WhereToGoRow, universal911: readonly WhereToGoSign[] = []): string[] {
  const erSigns: WhereToGoSign[] = [...row.er.keySigns, ...row.er.otherSigns, ...universal911];
  const out: string[] = [];
  const entries = [
    ...row.edFollowUpOffice.map((e) => ({ column: 'edFollowUpOffice', e })),
    ...row.regularDoctor.map((e) => ({ column: 'regularDoctor', e })),
    ...row.expected.map((e) => ({ column: 'expected', e })),
  ];
  const seen = new Set<string>();
  const push = (line: string) => {
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  };
  for (const { column, e } of entries) {
    for (const key of e.keys) {
      for (const sign of erSigns) {
        if (keysMatchText(sign.keys, key) && !(e.excludes && keysMatchText(e.excludes, key))) {
          push(`${row.conditionId}: ${column} ${e.id} key "${key}" is matched by ER sign ${sign.id}`);
        }
      }
    }
    for (const sign of erSigns) {
      for (const words of [sign.text.en, sign.text.es, ...sign.keys]) {
        if (entryMatchesText(e, words)) {
          push(`${row.conditionId}: ER sign ${sign.id} ("${words}") is answered by ${column} ${e.id}`);
        }
      }
    }
  }
  return out;
}

export function validateWhereToGoConfig(raw: unknown): WhereToGoValidation {
  const errors: string[] = [];
  const c = raw as Partial<WhereToGoConfig> | null;
  if (!c || c.schema !== WHERE_TO_GO_SCHEMA) return { ok: false, errors: ['wrong or missing schema'] };
  if (c.version !== WHERE_TO_GO_VERSION) errors.push('wrong version');
  if (c.status !== 'draft') errors.push('status must be draft');
  if (typeof c.reviewedBy !== 'string' || !c.reviewedBy.trim()) errors.push('reviewedBy is required');
  if (typeof c.edClinicianReview !== 'string' || !c.edClinicianReview.trim()) errors.push('edClinicianReview is required');
  checkText(errors, 'catchAll', c.catchAll);
  checkText(errors, 'defaultErAction', c.defaultErAction);
  checkText(errors, 'ifWorseGoToEr', c.ifWorseGoToEr);
  if (!Array.isArray(c.rows)) return { ok: false, errors: [...errors, 'rows must be an array'] };
  if (!Array.isArray(c.universal911) || c.universal911.length === 0) {
    return { ok: false, errors: [...errors, 'universal911 must be a non-empty array'] };
  }
  const universalIds = new Set<string>();
  for (const u of c.universal911) {
    checkEntry(errors, 'universal911', u, universalIds, true);
    if (u.call911 !== true) errors.push(`universal911 ${u.id}: call911 must be true`);
    if (u.covers !== undefined || u.deferToSpecific !== undefined || u.call911ByText !== undefined) {
      errors.push(`universal911 ${u.id}: covers, deferToSpecific and call911ByText are row-sign fields`);
    }
    checkSign(errors, 'universal911', u, new Set(), false);
  }

  const seen = new Set<string>();
  for (const [index, row] of c.rows.entries()) {
    const where = `rows[${index}]`;
    if (!row || !CONDITION_IDS.has(row.conditionId)) {
      errors.push(`${where}: unknown conditionId`);
      continue;
    }
    if (seen.has(row.conditionId)) errors.push(`${where}: duplicate conditionId ${row.conditionId}`);
    seen.add(row.conditionId);
    checkText(errors, `${row.conditionId}.label`, row.label);
    const er = row.er;
    if (!er || !Array.isArray(er.keySigns) || !Array.isArray(er.otherSigns)) {
      errors.push(`${row.conditionId}: er.keySigns and er.otherSigns are required`);
      continue;
    }
    if (er.keySigns.length < 2 || er.keySigns.length > 4) errors.push(`${row.conditionId}: er.keySigns needs 2 to 4 signs`);
    checkText(errors, `${row.conditionId}.er.action`, er.action);
    if (typeof er.actionIs911 !== 'boolean') errors.push(`${row.conditionId}: er.actionIs911 must be boolean`);
    const ids = new Set<string>();
    for (const s of er.keySigns) checkEntry(errors, `${row.conditionId}.er.keySigns`, s, ids, true);
    for (const s of er.otherSigns) checkEntry(errors, `${row.conditionId}.er.otherSigns`, s, ids, true);
    for (const s of [...er.keySigns, ...er.otherSigns]) {
      checkSign(errors, `${row.conditionId}.er`, s, universalIds, er.actionIs911 === true);
      if (s.deferToSpecific && !FALLBACK_ROW_IDS.has(row.conditionId)) {
        errors.push(`${row.conditionId}.er ${s.id}: deferToSpecific is for the keyed fallback rows only`);
      }
    }
    // Every universal 911 sign is in the row, as itself or covered by a row sign.
    const rowSignIds = new Set([...er.keySigns, ...er.otherSigns].map((s) => s.id));
    const covered = new Set([...er.keySigns, ...er.otherSigns].flatMap((s) => s.covers ?? []));
    for (const u of c.universal911) {
      if (!rowSignIds.has(u.id) && !covered.has(u.id)) errors.push(`${row.conditionId}: universal 911 sign ${u.id} is missing`);
      if (rowSignIds.has(u.id) && covered.has(u.id)) errors.push(`${row.conditionId}: universal 911 sign ${u.id} is both copied and covered`);
    }
    if (!Array.isArray(row.edFollowUpOffice) || !Array.isArray(row.regularDoctor) || !Array.isArray(row.expected)) {
      errors.push(`${row.conditionId}: edFollowUpOffice, regularDoctor and expected must be arrays`);
      continue;
    }
    for (const e of row.edFollowUpOffice) {
      checkEntry(errors, `${row.conditionId}.edFollowUpOffice`, e, ids, false);
      if (e.whenClosed !== 'go_to_er' && e.whenClosed !== 'call_regular_doctor') {
        errors.push(`${row.conditionId}.edFollowUpOffice ${e.id}: whenClosed must be go_to_er or call_regular_doctor`);
      }
    }
    for (const e of row.regularDoctor) checkEntry(errors, `${row.conditionId}.regularDoctor`, e, ids, false);
    for (const e of row.expected) checkEntry(errors, `${row.conditionId}.expected`, e, ids, false);
    if (!Array.isArray(row.sources) || row.sources.some((s) => typeof s !== 'string' || !SOURCE_REF.test(s))) {
      errors.push(`${row.conditionId}: sources must be source refs`);
    }
    errors.push(...findColumnOverlaps(row, c.universal911));
  }
  for (const id of WHERE_TO_GO_CONDITION_IDS) {
    if (!seen.has(id)) errors.push(`missing row for ${id}`);
  }
  return { ok: errors.length === 0, errors };
}

function underTestRunner(): boolean {
  return Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
}

let cached: WhereToGoConfig | null | undefined;

/**
 * The validated table, or null. Under a test runner an invalid or unreadable
 * file throws; in production it logs one error and returns null (callers keep
 * today's lines). Cached for the process; `resetWhereToGoConfigCache` for tests.
 */
export function loadWhereToGoConfig(options: { path?: string; raw?: unknown } = {}): WhereToGoConfig | null {
  const usesDefault = options.path === undefined && options.raw === undefined;
  if (usesDefault && cached !== undefined) return cached;
  let result: WhereToGoConfig | null = null;
  try {
    const raw = options.raw ?? JSON.parse(readFileSync(options.path ?? WHERE_TO_GO_PATH, 'utf8'));
    const validation = validateWhereToGoConfig(raw);
    if (!validation.ok) {
      throw new Error(`ed_where_to_go is invalid:\n${validation.errors.join('\n')}`);
    }
    result = raw as WhereToGoConfig;
  } catch (error) {
    if (underTestRunner()) throw error;
    logger.error('ED where-to-go table did not load; every ED line keeps today\'s wording', error, {
      callflowEvent: 'ed.where_to_go.config_invalid',
    });
    result = null;
  }
  if (usesDefault) cached = result;
  return result;
}

/** Test seam. */
export function resetWhereToGoConfigCache(): void {
  cached = undefined;
}

/** The rows for these condition ids, in the order given, unknown ids skipped, no duplicates. */
export function rowsFor(config: WhereToGoConfig, conditionIds: readonly string[]): WhereToGoRow[] {
  const out: WhereToGoRow[] = [];
  const seen = new Set<string>();
  for (const id of conditionIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const row = config.rows.find((r) => r.conditionId === (id as WhereToGoConditionId));
    if (row) out.push(row);
  }
  return out;
}
