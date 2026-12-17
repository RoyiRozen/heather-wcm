/**
 * record_wound_supplies_status → ONE open `supplies_missing` pending item per
 * patient (FEATURE_WOUND_CARE_PROTOCOL). Mirrors teach-back-v2/record.ts.
 *
 *   running_low | out  open the item, or rewrite the one already open
 *   in_house           complete the open one ("Patient reported supplies at home")
 *   unknown            writes nothing
 *
 * The item type existed with no writer; this is it, for wound calls only (the
 * tool is advertised on wound care calls and nowhere else). Never throws.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { pendingItemRepository } from '../../../../../packages/storage/src/repositories/pending-item-repository';
import { isFeatureEnabled } from '../feature-flags';
import { WOUND_SUPPLIES_STATUSES, type WoundSuppliesStatus } from './tools';

const logger = createLogger('wound-care-supplies');

export const WOUND_SUPPLIES_TASK_PREFIX = '[Wound supplies]';

type PendingItemLike = { id: string; itemType: string; description: string; status: string };

export interface WoundSuppliesDeps {
  findOpen?: (patientId: string) => Promise<PendingItemLike[]>;
  create?: (item: {
    patientId: string;
    itemType: 'supplies_missing';
    description: string;
    resolutionOwner: 'care_team';
    requiresPatientAction: boolean;
    source: 'call';
  }) => Promise<{ id: string }>;
  update?: (id: string, patch: { description: string }) => Promise<unknown>;
  complete?: (id: string, note: string) => Promise<unknown>;
  now?: () => Date;
}

export type WoundSuppliesResult =
  | { recorded: true; status: WoundSuppliesStatus; careTeamTask: 'opened' | 'updated' | 'closed' | 'none' }
  | { recorded: false; reason: string };

export function parseWoundSuppliesArgs(
  args: Record<string, unknown>
): { ok: true; status: WoundSuppliesStatus; items: string[]; patientWords: string } | { ok: false; reason: string } {
  const status = args.status;
  if (typeof status !== 'string' || !(WOUND_SUPPLIES_STATUSES as readonly string[]).includes(status)) {
    return { ok: false, reason: `status must be one of: ${WOUND_SUPPLIES_STATUSES.join(', ')}` };
  }
  const items = Array.isArray(args.items)
    ? args.items.filter((i): i is string => typeof i === 'string' && i.trim().length > 0).map((i) => i.trim().slice(0, 60))
    : [];
  const patientWords = typeof args.patientWords === 'string' ? args.patientWords.trim().slice(0, 200) : '';
  return { ok: true, status: status as WoundSuppliesStatus, items, patientWords };
}

export function woundSuppliesTaskDescription(status: 'running_low' | 'out', items: string[], patientWords: string): string {
  const what = items.length > 0 ? items.join(', ') : 'dressing supplies';
  const state = status === 'out' ? 'Out of' : 'Running low on (will run out within about three days)';
  const words = patientWords ? ` Patient said: "${patientWords}".` : '';
  return `${WOUND_SUPPLIES_TASK_PREFIX} ${state} ${what}.${words} Please arrange more supplies.`;
}

export async function handleWoundSuppliesStatus(
  args: Record<string, unknown>,
  ctx: { patientId: string | null },
  deps: WoundSuppliesDeps = {}
): Promise<WoundSuppliesResult> {
  if (!isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')) return { recorded: false, reason: 'wound care is off' };
  const parsed = parseWoundSuppliesArgs(args);
  if (!parsed.ok) return { recorded: false, reason: parsed.reason };
  if (!ctx.patientId) return { recorded: false, reason: 'no patient on this call' };
  const { status, items, patientWords } = parsed;
  if (status === 'unknown') return { recorded: true, status, careTeamTask: 'none' };

  const findOpen =
    deps.findOpen ??
    (async (patientId: string) => (await pendingItemRepository.findByPatientIdAndStatus(patientId, 'pending')) as PendingItemLike[]);
  try {
    const open = (await findOpen(ctx.patientId)).find(
      (item) => item.itemType === 'supplies_missing' && item.description.startsWith(WOUND_SUPPLIES_TASK_PREFIX)
    );
    if (status === 'in_house') {
      if (!open) return { recorded: true, status, careTeamTask: 'none' };
      const complete =
        deps.complete ??
        (async (id: string, note: string) => {
          await pendingItemRepository.appendResolutionAttempt(id, {
            at: (deps.now ?? (() => new Date()))().toISOString(),
            actor: 'agent:heather',
            action: 'patient_report',
            outcome: 'resolved',
            note,
          });
          return pendingItemRepository.markCompleted(id, 'agent:heather');
        });
      await complete(open.id, 'Patient reported supplies at home');
      return { recorded: true, status, careTeamTask: 'closed' };
    }
    const description = woundSuppliesTaskDescription(status, items, patientWords);
    if (open) {
      await (deps.update ?? ((id, patch) => pendingItemRepository.update(id, patch)))(open.id, { description });
      return { recorded: true, status, careTeamTask: 'updated' };
    }
    await (deps.create ?? ((item) => pendingItemRepository.create(item)))({
      patientId: ctx.patientId,
      itemType: 'supplies_missing',
      description,
      resolutionOwner: 'care_team',
      requiresPatientAction: false,
      source: 'call',
    });
    return { recorded: true, status, careTeamTask: 'opened' };
  } catch (error) {
    logger.error('Wound supplies status not stored', error, { status });
    return { recorded: false, reason: 'not stored; keep going, tell the care team in the summary' };
  }
}
