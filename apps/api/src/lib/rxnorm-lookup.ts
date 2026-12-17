/**
 * RxNorm concept lookup (CTP #3 Block 3.1, 2026-08-28).
 *
 * Resolves a medication name to an RxNorm CUI using the NLM's free RxNav REST
 * API — no key, no account, no cost. That is why the plan defers DrFirst (B25):
 * brand/generic mapping is the part we need today, and RxNorm already has it.
 *
 * Where this runs matters. It is called ONCE at enrollment and cached on the
 * medication row (0097), never on a voice turn — the same posture as the
 * DailyMed appearance lookup. A live call must never wait on a third-party
 * lookup, and a null CUI is a normal outcome that falls back to name matching.
 *
 * What it buys, in Dr. Jawad's words: Heather saying "Entresto, the one also
 * called sacubitril-valsartan" instead of picking one name and hoping the
 * patient recognises it.
 */
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('rxnorm-lookup');

const RXNAV_BASE = 'https://rxnav.nlm.nih.gov/REST';

/** Bounded so a slow public API can never stall an enrollment. */
export const RXNORM_TIMEOUT_MS = 4000;

/**
 * Strip dose, form, and route so "Furosemide 40mg tablet, take one daily"
 * becomes "furosemide". RxNav matches a drug name, not a sig line.
 */
export function normalizeMedicationNameForLookup(raw: string): string {
  return (raw ?? '')
    .toLowerCase()
    // Dose amounts, including slashed combination strengths. "24/26 mg" must go
    // in one piece: stripping only "26 mg" leaves a dangling "24/" that RxNav
    // cannot match (Entresto is written this way on almost every discharge
    // summary).
    .replace(/\b\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)*\s*(?:mg|mcg|g|ml|units?|iu|%)\b/g, ' ')
    // dose forms and routes
    .replace(
      /\b(tablets?|tabs?|capsules?|caps?|pills?|solution|suspension|syrup|injection|inhaler|patch|cream|ointment|oral|by mouth|po|daily|twice|once|nightly|bid|tid|qd|hs|prn|as needed|take|one|two)\b/g,
      ' '
    )
    // leftover punctuation and slashes that are not part of a combination name
    .replace(/[,;()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface RxNormResolution {
  cui: string | null;
  /** The name RxNav matched, useful for logging a surprising match. */
  matchedName?: string;
}

interface RxNavFetch {
  (url: string, init: { signal: AbortSignal }): Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }>;
}

/**
 * Look up one medication name.
 *
 * Best-effort by construction: every failure path — timeout, non-200, malformed
 * body, no match — returns `{ cui: null }` and logs. Nothing upstream should
 * branch on WHY it failed, only on whether a CUI came back.
 */
export async function resolveRxNormCui(
  medicationName: string,
  options: { fetchImpl?: RxNavFetch; timeoutMs?: number } = {}
): Promise<RxNormResolution> {
  const name = normalizeMedicationNameForLookup(medicationName);
  if (!name) return { cui: null };

  const doFetch = (options.fetchImpl ?? (globalThis.fetch as unknown as RxNavFetch)) as RxNavFetch;
  if (typeof doFetch !== 'function') return { cui: null };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? RXNORM_TIMEOUT_MS);
  try {
    // `search=2` lets RxNav fall back to a normalized/approximate match, which
    // is what handles the brand/generic and spelling cases we actually see.
    const url = `${RXNAV_BASE}/rxcui.json?name=${encodeURIComponent(name)}&search=2`;
    const res = await doFetch(url, { signal: controller.signal });
    if (!res.ok) {
      logger.warn('RxNav lookup returned non-OK', { medicationName: name, status: res.status });
      return { cui: null };
    }
    const body = (await res.json()) as {
      idGroup?: { rxnormId?: string[]; name?: string };
    };
    const cui = body?.idGroup?.rxnormId?.[0];
    if (!cui) return { cui: null };
    return { cui, matchedName: body?.idGroup?.name };
  } catch (error) {
    logger.warn('RxNav lookup failed; falling back to name matching', {
      medicationName: name,
      error: error instanceof Error ? error.message : String(error),
    });
    return { cui: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve a patient's medications at enrollment, sequentially and bounded.
 *
 * Sequential on purpose: this is a courtesy lookup against a free public API
 * during a non-urgent flow, and hammering NLM with a parallel burst per
 * enrollment is both rude and a good way to get rate-limited. `maxLookups`
 * caps the work for a patient with a very long list.
 */
export async function resolveRxNormForMedications(
  medications: Array<{ id: string; medicationName: string }>,
  options: {
    fetchImpl?: RxNavFetch;
    maxLookups?: number;
    onResolved?: (medicationId: string, cui: string) => Promise<void>;
  } = {}
): Promise<Array<{ medicationId: string; cui: string | null }>> {
  const limit = options.maxLookups ?? 15;
  const results: Array<{ medicationId: string; cui: string | null }> = [];

  for (const medication of medications.slice(0, limit)) {
    const { cui } = await resolveRxNormCui(medication.medicationName, {
      fetchImpl: options.fetchImpl,
    });
    results.push({ medicationId: medication.id, cui });
    if (cui && options.onResolved) {
      try {
        await options.onResolved(medication.id, cui);
      } catch (error) {
        logger.warn('Failed to persist resolved RxNorm CUI', {
          medicationId: medication.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return results;
}
