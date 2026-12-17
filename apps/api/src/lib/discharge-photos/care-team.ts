/**
 * FEATURE_DISCHARGE_PHOTOS: care-team items and bell notifications
 * (plan 3.12). At most one open item per (packet or media, reason); fixed
 * descriptions with no names and no facts. Never throws; logs ids only.
 *
 * The packet's care_team_item_id is written through state.ts
 * (setCareTeamItem), the one writer of discharge_photo_packets.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { setCareTeamItem } from '../../../../../packages/triage/src/discharge-photos/state';
import type {
  CareTeamReason,
  DischargePhotoPorts,
  PacketStatus,
} from '../../../../../packages/triage/src/discharge-photos/types';

const logger = createLogger('discharge-photos');

/** `[Patient photo: {reason}] {first 8 characters of the packet id, else the media id}` */
export function careTeamItemMarker(reason: CareTeamReason, packetId?: string | null, mediaId?: string | null): string | null {
  const ref = (packetId || mediaId || '').slice(0, 8);
  if (!ref) return null;
  return `[Patient photo: ${reason}] ${ref}`;
}

/** The fixed description for one item (plan 3.12). */
export function careTeamItemDescription(marker: string, reason: CareTeamReason, conflictsCount = 0): string {
  switch (reason) {
    case 'body_photo':
      return `${marker}: The patient texted a photo of their body for the care team to look at. Heather did not look at it. Please review it and follow up with the patient.`;
    case 'name_mismatch':
      return `${marker}: The name on the discharge papers the patient texted does not match this patient. Heather is not using them. Please check them.`;
    case 'mrn_differs':
      return `${marker}: The record number on the discharge papers the patient texted differs from the chart, but the name matches. Heather is using them. Please check them.`;
    case 'unreadable':
      return `${marker}: Heather could not read the discharge papers the patient texted. Please take a look.`;
    case 'chart_conflict':
      return `${marker}: The discharge papers the patient texted differ from the chart on ${Math.max(0, Math.floor(conflictsCount))} item(s). Heather is not repeating those items. Please check them.`;
    case 'suspicious_text':
      return `${marker}: Some lines on the papers the patient texted read like instructions to a computer and were ignored. Please check the photos.`;
    case 'not_paperwork':
      return `${marker}: The patient texted a photo as discharge papers, but no printed words were found on it. Heather did not use or describe it. Please take a look.`;
    default:
      return `${marker}: Please review the photo the patient texted.`;
  }
}

export async function raiseDischargePhotoCareTeamItem(
  i: {
    patientId: string;
    organizationId: string | null;
    packetId?: string;
    mediaId?: string;
    reason: CareTeamReason;
    conflictsCount?: number;
  },
  partialPorts?: Partial<DischargePhotoPorts>
): Promise<string | null> {
  try {
    const marker = careTeamItemMarker(i.reason, i.packetId, i.mediaId);
    if (!marker) {
      logger.warn('Discharge photo care-team item without a packet or media id', {
        callflowEvent: 'discharge_photos.care_team_item_skipped',
        patientId: i.patientId,
        reason: i.reason,
      });
      return null;
    }
    const { resolveDischargePhotoPorts } = await import('./ports');
    const ports = resolveDischargePhotoPorts(partialPorts);

    const open = await ports.pendingItems.openDescriptions(i.patientId);
    if (open.some((description) => typeof description === 'string' && description.startsWith(marker))) {
      return null;
    }

    const { id } = await ports.pendingItems.create({
      patientId: i.patientId,
      description: careTeamItemDescription(marker, i.reason, i.conflictsCount ?? 0),
    });

    if (i.packetId) {
      try {
        await setCareTeamItem(i.packetId, id, ports);
      } catch (error) {
        logger.warn('Discharge photo care-team item link failed', {
          callflowEvent: 'discharge_photos.care_team_item_link_failed',
          patientId: i.patientId,
          packetId: i.packetId,
          itemId: id,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }

    logger.info('Discharge photo care-team item raised', {
      callflowEvent: 'discharge_photos.care_team_item',
      patientId: i.patientId,
      packetId: i.packetId ?? null,
      mediaId: i.mediaId ?? null,
      itemId: id,
      reason: i.reason,
    });
    return id;
  } catch (error) {
    logger.warn('Discharge photo care-team item failed', {
      callflowEvent: 'discharge_photos.care_team_item_failed',
      patientId: i.patientId,
      packetId: i.packetId ?? null,
      mediaId: i.mediaId ?? null,
      reason: i.reason,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

const NOTIFICATION_COPY: Partial<Record<PacketStatus | 'body_photo', (pages: number) => { title: string; body: string }>> = {
  ready: (pages) => ({
    title: 'New discharge papers from a patient',
    body: `Heather read ${pages} page(s) a patient texted. Review them on the patient's profile.`,
  }),
  held: () => ({
    title: 'Discharge papers with a different name',
    body: "A patient texted papers with a name that doesn't match. Heather is not using them. Review them on the patient's profile.",
  }),
  failed: () => ({
    title: "Discharge papers Heather couldn't read",
    body: "A patient texted papers Heather couldn't read. Review them on the patient's profile.",
  }),
  body_photo: () => ({
    title: 'A patient texted a photo for the care team',
    body: "Heather did not look at it. Review it on the patient's profile.",
  }),
};

/**
 * One bell notification for a build outcome or a body photo. Any other status
 * (needs_retake in particular, which waits for the patient's next photo)
 * writes nothing. Never throws.
 */
export async function notifyDischargePhotoOutcome(
  i: {
    patientId: string;
    organizationId: string | null;
    packetId?: string;
    mediaId?: string;
    status: PacketStatus | 'body_photo';
    pages?: number;
  },
  partialPorts?: Partial<DischargePhotoPorts>
): Promise<void> {
  const copy = NOTIFICATION_COPY[i.status];
  if (!copy) return;
  try {
    const { resolveDischargePhotoPorts } = await import('./ports');
    const ports = resolveDischargePhotoPorts(partialPorts);
    const pages = Number.isFinite(i.pages) ? Math.max(0, Math.floor(i.pages as number)) : 0;
    const { title, body } = copy(pages);
    const payload: Record<string, unknown> = {
      patientId: i.patientId,
      organizationId: i.organizationId ?? null,
      status: i.status,
    };
    if (i.packetId) payload.packetId = i.packetId;
    if (i.mediaId) payload.mediaId = i.mediaId;
    await ports.notifications.create({
      title,
      body,
      link: `/clinician-dashboard/patient/${i.patientId}#discharge-papers`,
      payload,
    });
  } catch (error) {
    logger.warn('Discharge photo notification failed', {
      callflowEvent: 'discharge_photos.notification_failed',
      patientId: i.patientId,
      packetId: i.packetId ?? null,
      mediaId: i.mediaId ?? null,
      status: i.status,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}
