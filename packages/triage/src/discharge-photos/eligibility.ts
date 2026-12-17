/**
 * FEATURE_DISCHARGE_PHOTOS: who is on the lane, and the settings (plan 3.1, 3.2).
 *
 * Flags first: with either flag off, isDischargePhotosLanePatient does no I/O
 * at all. The org lookup fails closed (an error means "not eligible") and the
 * function never throws. Repositories are imported lazily, inside functions.
 */
import { isFeatureEnabled } from '../../../../apps/api/src/lib/feature-flags';
import { isConsumerPatient } from '../../../storage/src/lib/consumer-patient';
import { isQrSignupPatient } from '../../../storage/src/lib/qr-signup-patient';
import type { Patient } from '../../../storage/src/schema';
import {
  DEFAULT_PASS_INTERVAL_MS,
  DEFAULT_SETTLE_LIVE_MS,
  DEFAULT_SETTLE_MS,
  DEFAULT_USABLE_DAYS,
  type DischargePhotoPorts,
} from './types';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const ORG_SLUG_CACHE_MS = 5 * 60 * 1000;
const QR_NO_ORG_TOKEN = 'qr_no_org';
const DEFAULT_ORG_SLUG = 'demo';

type PhotoFlag = 'FEATURE_PATIENT_PHOTOS' | 'FEATURE_DISCHARGE_PHOTOS';

function flagOn(flag: PhotoFlag, env: NodeJS.ProcessEnv): boolean {
  if (env === process.env) return isFeatureEnabled(flag);
  const raw = env[flag];
  if (!raw) return false;
  return TRUE_VALUES.has(raw.trim().toLowerCase());
}

const YES_WORDS = new Set(['YES', 'Y', 'CONFIRM']);

/** The webhook's YES/Y/CONFIRM keyword test (trimmed, uppercased). */
export function isYesKeyword(body: string | null | undefined): boolean {
  return YES_WORDS.has(String(body ?? '').trim().toUpperCase());
}

/**
 * TWILIO_SIGNATURE_PHOTO_TEXTS (1/true/yes/on): an inbound text the photo lane
 * acts on (media, or a bare YES) must carry a valid Twilio signature
 * (`requirePhotoTextTwilioSignature`). Off by default. Every org other than
 * `demo`, and no-org QR signups, are on the lane only while it is on, so
 * widening DISCHARGE_PHOTOS_ORG_SLUGS can never expose real patients to
 * forged photo texts.
 */
export function isPhotoTextSignatureRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.TWILIO_SIGNATURE_PHOTO_TEXTS;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

/** Both FEATURE_DISCHARGE_PHOTOS and FEATURE_PATIENT_PHOTOS are on. */
export function isDischargePhotosEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn('FEATURE_DISCHARGE_PHOTOS', env) && flagOn('FEATURE_PATIENT_PHOTOS', env);
}

/** A kill switch is off only when its trimmed, lowercased value is exactly 'false'. */
function killSwitchOn(raw: string | undefined): boolean {
  return (raw ?? '').trim().toLowerCase() !== 'false';
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return fallback;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function isAskEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return killSwitchOn(env.DISCHARGE_PHOTOS_ASK);
}

export function isLiveCallEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return killSwitchOn(env.DISCHARGE_PHOTOS_LIVE_CALL);
}

export function isQrInviteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DISCHARGE_PHOTOS_QR_INVITE;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

export function settleMs(liveCall: boolean, env: NodeJS.ProcessEnv = process.env): number {
  return liveCall
    ? positiveNumber(env.DISCHARGE_PHOTOS_SETTLE_LIVE_MS, DEFAULT_SETTLE_LIVE_MS)
    : positiveNumber(env.DISCHARGE_PHOTOS_SETTLE_MS, DEFAULT_SETTLE_MS);
}

export function usableDays(env: NodeJS.ProcessEnv = process.env): number {
  return positiveNumber(env.DISCHARGE_PHOTOS_USABLE_DAYS, DEFAULT_USABLE_DAYS);
}

export function passIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveNumber(env.DISCHARGE_PHOTOS_PASS_MS, DEFAULT_PASS_INTERVAL_MS);
}

/**
 * Comma-separated org slugs (trimmed, lowercased). The token `qr_no_org` admits
 * a no-org QR signup. Unset or blank means `demo` only.
 */
export function parseOrgSlugAllowlist(raw: string | undefined): { slugs: Set<string>; allowQrNoOrg: boolean } {
  const tokens = (raw ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return { slugs: new Set([DEFAULT_ORG_SLUG]), allowQrNoOrg: false };
  const slugs = new Set<string>();
  let allowQrNoOrg = false;
  for (const t of tokens) {
    if (t === QR_NO_ORG_TOKEN) allowQrNoOrg = true;
    else slugs.add(t);
  }
  return { slugs, allowQrNoOrg };
}

// ----------------------------------------------------------------------------
// Org slug cache (5 minutes; slugs and nulls are cached, errors are not)
// ----------------------------------------------------------------------------

const orgSlugCache = new Map<string, { slug: string | null; at: number }>();

export function resetEligibilityCacheForTests(): void {
  orgSlugCache.clear();
}

async function realOrgSlug(organizationId: string): Promise<string | null> {
  const { organizationRepository } = await import('../../../storage/src/repositories/organization-repository');
  const org = await organizationRepository.getById(organizationId);
  return org?.slug ?? null;
}

async function lookupOrgSlug(organizationId: string, ports: Partial<DischargePhotoPorts> | undefined): Promise<string | null> {
  const nowMs = (ports?.now ? ports.now() : new Date()).getTime();
  const cached = orgSlugCache.get(organizationId);
  if (cached && nowMs - cached.at < ORG_SLUG_CACHE_MS) return cached.slug;
  const lookup = ports?.orgSlug ?? realOrgSlug;
  const slug = await lookup(organizationId); // throws -> caller fails closed, nothing cached
  orgSlugCache.set(organizationId, { slug, at: nowMs });
  return slug;
}

/**
 * Lane rules, in order: flags (no I/O when off), patient present, not opted
 * out, not a consumer, language en/es/null, then the org allowlist (or
 * `qr_no_org` + a QR signup when there is no org). Any org but `demo`, and a
 * no-org QR signup, also needs TWILIO_SIGNATURE_PHOTO_TEXTS. Never throws.
 */
export async function isDischargePhotosLanePatient(
  patient: Pick<Patient, 'id' | 'organizationId' | 'optOutAt' | 'language' | 'caseContext'> | null | undefined,
  ports?: Partial<DischargePhotoPorts>
): Promise<boolean> {
  try {
    if (!isDischargePhotosEnabled()) return false;
    if (!patient) return false;
    if (patient.optOutAt) return false;
    if (isConsumerPatient(patient)) return false;
    const language = String(patient.language ?? '').trim().toLowerCase();
    if (language !== '' && language !== 'en' && language !== 'es') return false;

    const { slugs, allowQrNoOrg } = parseOrgSlugAllowlist(process.env.DISCHARGE_PHOTOS_ORG_SLUGS);
    const signed = isPhotoTextSignatureRequired();
    if (!patient.organizationId) return allowQrNoOrg && signed && isQrSignupPatient(patient);
    const slug = await lookupOrgSlug(patient.organizationId, ports);
    if (!slug) return false;
    const normalizedSlug = slug.trim().toLowerCase();
    if (!slugs.has(normalizedSlug)) return false;
    return normalizedSlug === DEFAULT_ORG_SLUG || signed;
  } catch {
    return false;
  }
}
