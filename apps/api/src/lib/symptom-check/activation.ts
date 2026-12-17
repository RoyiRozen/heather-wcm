/**
 * isSymptomCheckActiveFor: is the symptom check on for this patient, this
 * conversation, this surface? Every prompt, tool and net change of the pathway
 * is keyed on it, never on the bare flag (sibling 1.4, invariants 3 and 4).
 *
 * Order (cheap checks first; the flag first with no I/O when off):
 *   1. FEATURE_SYMPTOM_CHECK on;
 *   2. the surface registers a check tool (gather voice, /api/voice/fallback,
 *      the legacy outbound TwiML path and the persisted HF SMS prompt never do);
 *   3. not a wound-care call; not a Consumer Heather patient;
 *   4. the conversation's language is approved in the data (default en only);
 *   5. both clinical files load and validate;
 *   6. the conversation's lane is the patient's lane (resolveSymptomCheckLane),
 *      and the family is checked on it (chest everywhere; breathing and
 *      heartbeat on non-ED lanes only);
 *   7. chest: the ED_CHEST_CHECK kill switch is not off (the chest data both
 *      lanes use);
 *   8. ED lanes: FEATURE_ED_KNOWLEDGE_BANK on, and the patient has bank
 *      conditions for their org (the caller resolves them);
 *   9. the org is in SYMPTOM_CHECK_ORG_SLUGS (default demo,clinical-studio);
 *  10. the sweep's heartbeat is fresher than sweepStaleMinutes, so a stopped
 *      scheduler never leaves texts without their answer timer.
 * Any error means inactive, with one loud log line per process.
 *
 * Not on DISALLOWED_PILOT_FLAGS: enabling it for WCM ED, Lenox Hill or CTP
 * study patients needs Brock's sign-off (docs/symptom-check/OWED.md).
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isConsumerPatient } from '../../../../../packages/storage/src/lib/consumer-patient';
import type { Patient } from '../../../../../packages/storage/src/schema';
import { loadSymptomCheckConfig, type LoadResult } from '../../../../../packages/triage/src/symptom-check/config';
import { familiesCheckedOn } from '../../../../../packages/triage/src/symptom-check/detect';
import { resolveSymptomCheckLane } from '../../../../../packages/triage/src/symptom-check/lane';
import {
  SWEEP_HEARTBEAT_KEY,
  type Lang,
  type SymptomCheckConfig,
  type SymptomFamily,
  type SymptomLane,
} from '../../../../../packages/triage/src/symptom-check/types';
import { edChestCheckEnabled } from '../ed-knowledge/chest-check';
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from '../feature-flags';

const logger = createLogger('symptom-check');

export type SymptomCheckSurface =
  | 'voice_realtime'
  | 'sms'
  | 'web'
  | 'studio'
  | 'voice_lab'
  | 'playground'
  | 'dashboard_sim'
  | 'gather_voice'
  | 'voice_fallback'
  | 'outbound_twiml'
  | 'hf_sms_persisted';

/** Surfaces where the pathway registers a check tool (phase 2). The others keep today's text. */
export const SURFACES_WITH_CHECK_TOOL: ReadonlySet<SymptomCheckSurface> = new Set([
  'voice_realtime',
  'sms',
  'web',
  'studio',
  'voice_lab',
  'playground',
  'dashboard_sim',
]);

export const DEFAULT_SYMPTOM_CHECK_ORG_SLUGS = ['demo', 'clinical-studio'];

export interface ActivationPatient {
  id: string;
  organizationId?: string | null;
  language?: string | null;
  caseContext?: unknown;
  conditionRoute?: string | null;
  edDiagnosis?: string | null;
}

export interface ActivationOptions {
  /** The lane this conversation's prompt and tools were built for. */
  lane: SymptomLane | null | undefined;
  surface: SymptomCheckSurface;
  /** Defaults to chest. */
  family?: SymptomFamily;
  /** The conversation's language (defaults to the patient's). */
  language?: string | null;
  callVariant?: string | null;
  /** The patient's ED knowledge-bank conditions for their org (ED lanes). */
  edConditionIds?: readonly string[] | null;
}

export interface ActivationDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  config?: () => LoadResult;
  orgSlug?: (organizationId: string) => Promise<string | null>;
  sweepHeartbeat?: () => Promise<Date | null>;
  log?: (event: string, fields: Record<string, string | number | boolean | null>) => void;
}

export type ActivationReason =
  | 'active'
  | 'flag_off'
  | 'surface'
  | 'wound_care'
  | 'consumer'
  | 'language'
  | 'config'
  | 'lane'
  | 'family_not_checked'
  | 'chest_kill_switch'
  | 'ed_bank_off'
  | 'ed_no_conditions'
  | 'org'
  | 'sweep_stale'
  | 'error';

export interface Activation {
  active: boolean;
  reason: ActivationReason;
}

const ORG_SLUG_CACHE_MS = 5 * 60 * 1000;
const HEARTBEAT_CACHE_MS = 15 * 1000;
const orgSlugCache = new Map<string, { slug: string | null; at: number }>();
let heartbeatCache: { value: Date | null; at: number } | null = null;
const loudOnce = new Set<string>();

/** Test seam. */
export function resetSymptomCheckActivationCaches(): void {
  orgSlugCache.clear();
  heartbeatCache = null;
  loudOnce.clear();
}

export function symptomCheckOrgSlugs(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env.SYMPTOM_CHECK_ORG_SLUGS;
  const list = raw && raw.trim() ? raw.split(',') : DEFAULT_SYMPTOM_CHECK_ORG_SLUGS;
  return new Set(list.map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function isFlagOn(env: NodeJS.ProcessEnv | undefined): boolean {
  if (!env) return isFeatureEnabled('FEATURE_SYMPTOM_CHECK');
  const raw = env.FEATURE_SYMPTOM_CHECK;
  return Boolean(raw) && ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function flagOn(env: NodeJS.ProcessEnv | undefined, name: string): boolean {
  const raw = (env ?? process.env)[name];
  return Boolean(raw) && ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

async function realOrgSlug(organizationId: string): Promise<string | null> {
  const { organizationRepository } = await import('../../../../../packages/storage/src/repositories/organization-repository');
  const org = await organizationRepository.getById(organizationId);
  return org?.slug ?? null;
}

async function realHeartbeat(): Promise<Date | null> {
  const { systemSettingsRepository } = await import('../../../../../packages/storage/src/repositories/system-settings-repository');
  const value = await systemSettingsRepository.get(SWEEP_HEARTBEAT_KEY);
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

function normalizeLanguage(value: string | null | undefined): Lang | 'other' {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '' || v === 'en' || v.startsWith('en-')) return 'en';
  if (v === 'es' || v.startsWith('es-')) return 'es';
  return 'other';
}

function shout(deps: ActivationDeps, key: string, fields: Record<string, string | number | boolean | null>): void {
  if (loudOnce.has(key)) return;
  loudOnce.add(key);
  if (deps.log) deps.log(key, fields);
  else logger.error('Symptom check is off for this process', { callflowEvent: `symptom_check.${key}`, ...fields });
}

export async function symptomCheckActivation(
  patient: ActivationPatient,
  options: ActivationOptions,
  deps: ActivationDeps = {}
): Promise<Activation> {
  const off = (reason: ActivationReason): Activation => ({ active: false, reason });
  try {
    if (!isFlagOn(deps.env)) return off('flag_off');
    if (!SURFACES_WITH_CHECK_TOOL.has(options.surface)) return off('surface');
    if (options.callVariant === 'wound_care') return off('wound_care');
    if (isConsumerPatient({ caseContext: (patient.caseContext ?? null) as Patient['caseContext'] })) return off('consumer');

    const loaded = (deps.config ?? (() => loadSymptomCheckConfig()))();
    if (!loaded.ok) {
      shout(deps, 'config_invalid', { error: loaded.error.slice(0, 200) });
      return off('config');
    }
    const config = loaded.config;
    const language = normalizeLanguage(options.language ?? patient.language);
    if (language === 'other' || !config.languages.includes(language)) return off('language');

    const resolved = resolveSymptomCheckLane({
      edDischargeProtocolEnabled: deps.env ? flagOn(deps.env, 'ED_DISCHARGE_PROTOCOL_ENABLED') : isEdDischargeProtocolEnabled(),
      conditionRoute: patient.conditionRoute,
      edDiagnosis: patient.edDiagnosis,
    });
    if (resolved === null || !options.lane || resolved !== options.lane) return off('lane');
    const family = options.family ?? 'chest';
    if (!config.families[family].lanes.includes(resolved)) return off('family_not_checked');

    if (family === 'chest' && !edChestCheckEnabled(deps.env ?? process.env)) return off('chest_kill_switch');
    if (resolved === 'ed') {
      if (!flagOn(deps.env, 'FEATURE_ED_KNOWLEDGE_BANK')) return off('ed_bank_off');
      if (!options.edConditionIds || options.edConditionIds.length === 0) return off('ed_no_conditions');
    }

    const now = (deps.now ?? (() => new Date()))().getTime();
    if (!patient.organizationId) return off('org');
    let slug: string | null;
    const cached = orgSlugCache.get(patient.organizationId);
    if (cached && now - cached.at < ORG_SLUG_CACHE_MS) slug = cached.slug;
    else {
      slug = await (deps.orgSlug ?? realOrgSlug)(patient.organizationId);
      orgSlugCache.set(patient.organizationId, { slug, at: now });
    }
    if (!slug || !symptomCheckOrgSlugs(deps.env ?? process.env).has(slug.trim().toLowerCase())) return off('org');

    let beat: Date | null;
    if (heartbeatCache && now - heartbeatCache.at < HEARTBEAT_CACHE_MS) beat = heartbeatCache.value;
    else {
      beat = await (deps.sweepHeartbeat ?? realHeartbeat)();
      heartbeatCache = { value: beat, at: now };
    }
    if (!beat || now - beat.getTime() > config.settings.sweepStaleMinutes * 60_000) {
      shout(deps, 'sweep_stale', { lastBeatMs: beat ? beat.getTime() : null });
      return off('sweep_stale');
    }
    return { active: true, reason: 'active' };
  } catch (err) {
    shout(deps, 'activation_error', { error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' });
    return off('error');
  }
}

/** True only when every condition above holds. Never throws. */
export async function isSymptomCheckActiveFor(
  patient: ActivationPatient,
  options: ActivationOptions,
  deps: ActivationDeps = {}
): Promise<boolean> {
  return (await symptomCheckActivation(patient, options, deps)).active;
}

/**
 * The families the pathway is active for on one conversation, in order
 * (chest first). Flag first; [] means inactive. Never throws.
 */
export async function activeSymptomCheckFamilies(
  patient: ActivationPatient,
  options: Omit<ActivationOptions, 'family'>,
  config: SymptomCheckConfig,
  deps: ActivationDeps = {}
): Promise<SymptomFamily[]> {
  const out: SymptomFamily[] = [];
  if (!options.lane) return out;
  for (const family of familiesCheckedOn(config, options.lane)) {
    if ((await symptomCheckActivation(patient, { ...options, family }, deps)).active) out.push(family);
  }
  return out;
}
