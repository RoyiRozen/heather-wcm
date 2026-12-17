/**
 * The wound care inputs for one call (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * `resolveWoundCareInputs` is called from the ONE ED context builder
 * (buildEdDischargeContextForPatient), so every voice call site gets it with a
 * single pass-through. Flag FIRST, then English, then the org's site content,
 * then the preset: an HF or ED call with the flag off pays no lookup, and one
 * with the flag on but off the lane pays one indexed read.
 *
 * `readRunningWoundTouchpoint` finds the touchpoint that is running now (the
 * same rule as readTransitionsLaneAndPurpose: in_progress first, else the
 * latest already-due pending/overdue row) and reads the tree state the runner
 * tagged on its definitionSnapshot (`woundCheck`). Runner-added calls carry the
 * `manual_` purpose prefix addTouchpointToProtocol writes; it is stripped here.
 *
 * Never throws: any failure means "not a wound care call", so the call keeps
 * the standard ED prompt.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { patientProtocolRepository } from '../../../../../packages/storage/src/repositories/patient-protocol-repository';
import { organizationRepository } from '../../../../../packages/storage/src/repositories/organization-repository';
import { isWoundCareLanePatient } from '../../../../../packages/storage/src/lib/wound-care-lane';
import { WOUND_CARE_VARIANT } from '../../../../../packages/storage/src/lib/call-zero-touchpoint';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../../packages/storage/src/lib/local-time';
import {
  isWoundCallPurpose,
  type WoundCallPurpose,
} from '../../../../../packages/triage/src/wound-check-decision';
import { isFeatureEnabled } from '../feature-flags';
import type { WoundCareCallInputs } from '../wound-pathway-types';
import { loadWoundCareForOrg } from './sites';
import { buildWoundCareFacts } from './facts';
import { formatWoundCallDay, formatWoundCallDayAndTime } from './format';

const logger = createLogger('wound-care-context');

/** The snapshot tag the runner writes on every tree-scheduled call. */
export const WOUND_CHECK_SNAPSHOT_TAG = 'woundCheck';

export interface WoundCheckSnapshotTag {
  firstPositiveAt: string | null;
  treeScheduledCalls: number;
  fromTranscriptId?: string | null;
}

export interface RunningWoundTouchpoint {
  scheduledTouchpointId: string;
  patientProtocolId: string;
  purpose: WoundCallPurpose | null;
  firstPositiveAt: string | null;
  treeScheduledCalls: number;
}

type TouchpointRow = {
  id?: unknown;
  patientProtocolId?: unknown;
  definitionSnapshot?: unknown;
  status?: unknown;
  scheduledAt?: unknown;
};

export interface WoundContextDeps {
  findActiveByPatientId?: (id: string) => Promise<Array<{ id: string }>>;
  findScheduledTouchpoints?: (protocolId: string) => Promise<TouchpointRow[]>;
  now?: () => Date;
}

/** `manual_ed_wound_recheck_call` → `ed_wound_recheck_call`. */
export function normalizeWoundPurpose(raw: unknown): WoundCallPurpose | null {
  if (typeof raw !== 'string') return null;
  const purpose = raw.trim().replace(/^manual_/, '');
  return isWoundCallPurpose(purpose) ? purpose : null;
}

export function readWoundCheckTag(snapshot: unknown): WoundCheckSnapshotTag {
  const tag = (snapshot as Record<string, unknown> | null | undefined)?.[WOUND_CHECK_SNAPSHOT_TAG] as
    | Record<string, unknown>
    | undefined;
  const count = Number(tag?.treeScheduledCalls);
  return {
    firstPositiveAt: typeof tag?.firstPositiveAt === 'string' ? tag.firstPositiveAt : null,
    treeScheduledCalls: Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0,
    ...(typeof tag?.fromTranscriptId === 'string' ? { fromTranscriptId: tag.fromTranscriptId } : {}),
  };
}

function isWoundRow(snapshot: Record<string, unknown> | null | undefined): boolean {
  return Boolean(snapshot) && (normalizeWoundPurpose(snapshot?.purpose) !== null || snapshot?.callVariant === WOUND_CARE_VARIANT);
}

export async function readRunningWoundTouchpoint(
  patientId: string,
  deps: WoundContextDeps = {}
): Promise<RunningWoundTouchpoint | null> {
  const findProtocols =
    deps.findActiveByPatientId ?? ((id: string) => patientProtocolRepository.findActiveByPatientId(id));
  const findTouchpoints =
    deps.findScheduledTouchpoints ??
    ((protocolId: string) => patientProtocolRepository.findScheduledTouchpoints(protocolId) as Promise<TouchpointRow[]>);
  const now = (deps.now ?? (() => new Date()))().getTime();

  let best: (RunningWoundTouchpoint & { rank: number; at: number }) | null = null;
  for (const protocol of await findProtocols(patientId)) {
    for (const row of await findTouchpoints(protocol.id)) {
      const snapshot = row.definitionSnapshot as Record<string, unknown> | null | undefined;
      if (!isWoundRow(snapshot)) continue;
      const status = String(row.status ?? '');
      const rank = status === 'in_progress' ? 2 : status === 'pending' || status === 'overdue' ? 1 : 0;
      if (rank === 0) continue;
      const at = new Date(String(row.scheduledAt ?? 0)).getTime() || 0;
      if (rank === 1 && at > now) continue;
      if (!best || rank > best.rank || (rank === best.rank && at > best.at)) {
        const tag = readWoundCheckTag(snapshot);
        best = {
          scheduledTouchpointId: String(row.id ?? ''),
          patientProtocolId: String(row.patientProtocolId ?? protocol.id),
          purpose: normalizeWoundPurpose(snapshot?.purpose) ?? 'ed_wound_first_call',
          firstPositiveAt: tag.firstPositiveAt,
          treeScheduledCalls: tag.treeScheduledCalls,
          rank,
          at,
        };
      }
    }
  }
  if (!best) return null;
  const { rank: _rank, at: _at, ...running } = best;
  return running;
}

/** The next pending call after now, excluding the running one. */
async function readNextContact(
  patientId: string,
  excludeId: string | null,
  timeZone: string,
  deps: WoundContextDeps
): Promise<string | undefined> {
  const findProtocols =
    deps.findActiveByPatientId ?? ((id: string) => patientProtocolRepository.findActiveByPatientId(id));
  const findTouchpoints =
    deps.findScheduledTouchpoints ??
    ((protocolId: string) => patientProtocolRepository.findScheduledTouchpoints(protocolId) as Promise<TouchpointRow[]>);
  const now = (deps.now ?? (() => new Date()))().getTime();
  let next: number | null = null;
  for (const protocol of await findProtocols(patientId)) {
    for (const row of await findTouchpoints(protocol.id)) {
      if (String(row.id ?? '') === excludeId) continue;
      if (String(row.status ?? '') !== 'pending') continue;
      const snapshot = row.definitionSnapshot as { channel?: string } | null | undefined;
      if ((snapshot?.channel ?? 'call') !== 'call') continue;
      const at = new Date(String(row.scheduledAt ?? 0)).getTime();
      if (!Number.isFinite(at) || at <= now) continue;
      if (next === null || at < next) next = at;
    }
  }
  return next === null ? undefined : formatWoundCallDayAndTime(new Date(next), timeZone);
}

export async function resolveWoundCareInputs(
  patient: { id: string; language?: string | null; organizationId?: string | null; caseContext?: unknown },
  opts: { workupSummary?: string } = {},
  deps: WoundContextDeps & {
    orgSlugFor?: (organizationId: string) => Promise<string | null>;
    isOnLane?: (patientId: string) => Promise<boolean>;
    timeZoneFor?: (patientProtocolId: string) => Promise<string>;
  } = {}
): Promise<WoundCareCallInputs | undefined> {
  if (!isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')) return undefined;
  try {
    const language = (patient.language ?? 'en').trim().toLowerCase();
    if (language !== 'en' && !language.startsWith('en-')) return undefined;
    const orgSlug = patient.organizationId
      ? deps.orgSlugFor
        ? await deps.orgSlugFor(patient.organizationId)
        : ((await organizationRepository.getById(patient.organizationId).catch(() => null))?.slug ?? null)
      : null;
    const site = loadWoundCareForOrg(orgSlug);
    if (!site) return undefined;
    const onLane = deps.isOnLane ? await deps.isOnLane(patient.id) : await isWoundCareLanePatient(patient.id);
    if (!onLane) return undefined;

    const running = await readRunningWoundTouchpoint(patient.id, deps);
    const timeZone = running
      ? deps.timeZoneFor
        ? await deps.timeZoneFor(running.patientProtocolId)
        : await patientProtocolRepository.resolveSchedulingTimeZone(running.patientProtocolId)
      : DEFAULT_PATIENT_TIMEZONE;
    const nextContact = await readNextContact(patient.id, running?.scheduledTouchpointId ?? null, timeZone, deps);
    const facts = buildWoundCareFacts({
      caseContext: patient.caseContext,
      workupSummary: opts.workupSummary,
      nextContact,
    });
    const firstPositiveDay =
      running?.firstPositiveAt && !Number.isNaN(Date.parse(running.firstPositiveAt))
        ? formatWoundCallDay(new Date(running.firstPositiveAt), timeZone)
        : undefined;
    return {
      pathway: site.pathway,
      tree: site.tree,
      facts,
      draft: site.draft,
      touchpoint: {
        purpose: running?.purpose ?? null,
        firstPositiveAt: running?.firstPositiveAt ?? null,
        ...(firstPositiveDay ? { firstPositiveDay } : {}),
        treeScheduledCalls: running?.treeScheduledCalls ?? 0,
      },
    };
  } catch (error) {
    logger.warn('Wound care inputs unavailable; the call keeps the standard ED prompt', {
      patientId: patient.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
