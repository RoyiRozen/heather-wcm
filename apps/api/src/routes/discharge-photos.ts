/**
 * Discharge photo routes, mounted at /api/discharge-photos.
 *
 *   GET   /status                  { enabled }, always answers so the dashboard
 *                                  can decide whether to show the card and tab.
 *   GET   /patients/:patientId     one patient's packets + body photos
 *   GET   /queue?filter=           the org-scoped review queue
 *   GET   /media/:mediaId/image    the photo bytes (staff only, audited, no-store)
 *   PATCH /packets/:id/review      reviewed | corrected | rejected
 *
 * FEATURE_DISCHARGE_PHOTOS off -> everything except /status is a 404.
 * Out-of-scope patients are 404, never 403. The PATCH goes through
 * reviewPacket in packages/triage/src/discharge-photos/state.ts, the one writer.
 *
 * PHI: log lines carry ids, counts and fixed codes only. The Twilio media URL
 * is never returned or logged; page text, captions and facts are never logged.
 */
import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';
import { isDischargePhotosEnabled } from '../../../../packages/triage/src/discharge-photos/eligibility';
import { factsFromCorrectionLines } from '../../../../packages/triage/src/discharge-photos/packet-rules';
import { reviewPacket } from '../../../../packages/triage/src/discharge-photos/state';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { dischargePhotoRepository } from '../../../../packages/storage/src/repositories/discharge-photo-repository';
import { messageMediaRepository } from '../../../../packages/storage/src/repositories/message-media-repository';
import type { DischargePhotoPacket, FactSection, MessageMedia, Patient } from '../../../../packages/storage/src/schema';
import { buildMediaView, buildPacketView, type MediaView, type PacketView } from '../lib/discharge-photos/view';
import { fetchTwilioMediaSafely } from '../lib/discharge-photos/media-fetch';
import { ImagePrepError, prepareImageForDisplay } from '../lib/discharge-photos/image-prep';
import { emitDischargePhotoUpdate } from '../lib/discharge-photos/emitter';

const logger = createLogger('discharge-photo-routes');
const router = express.Router();

const DAY_MS = 86_400_000;
const PATIENT_PACKET_LIMIT = 10;
const PATIENT_BODY_PHOTO_DAYS = 90;
const QUEUE_DAYS = 30;
const QUEUE_PACKET_LIMIT = 200;
const QUEUE_BODY_PHOTO_LIMIT = 100;
const REVIEW_NOTE_MAX = 500;
const USER_AGENT_MAX = 300;

const HEIC_MESSAGE = "This photo format can't be shown in the browser.";
const PHOTO_FAILED_MESSAGE = "Couldn't load this photo.";

router.use(requireAuth);
router.use(resolveOrgScope);

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isDischargePhotosEnabled() });
});

router.use((_req: Request, res: Response, next) => {
  if (!isDischargePhotosEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

function displayName(patient: Patient | undefined): string {
  return [patient?.firstName, patient?.lastName].filter(Boolean).join(' ').trim() || 'Name not recorded';
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name : 'unknown';
}

async function packetViews(packets: DischargePhotoPacket[]): Promise<PacketView[]> {
  const pages = await Promise.all(packets.map((p) => messageMediaRepository.listPagesForPacket(p.id)));
  return packets.map((packet, index) => buildPacketView(packet, pages[index] ?? []));
}

// ---------------------------------------------------------------- patient

router.get('/patients/:patientId', async (req: Request, res: Response) => {
  try {
    const patient = await patientRepository.findById(req.params.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const since = new Date(Date.now() - PATIENT_BODY_PHOTO_DAYS * DAY_MS);
    const [packets, bodyPhotos] = await Promise.all([
      dischargePhotoRepository.listForPatient(patient.id, { limit: PATIENT_PACKET_LIMIT }),
      messageMediaRepository.listBodyPhotosForPatient(patient.id, since),
    ]);
    res.json({
      packets: await packetViews(packets),
      bodyPhotos: bodyPhotos.map(buildMediaView),
    });
  } catch (error) {
    logger.error('Failed to load patient discharge photos', undefined, {
      callflowEvent: 'discharge_photos.route_failed',
      route: 'patient',
      patientId: req.params.patientId,
      error: errorCode(error),
    });
    res.status(500).json({ error: 'Failed to load discharge photos' });
  }
});

// ---------------------------------------------------------------- queue

export type QueueRow =
  | { kind: 'packet'; patientId: string; patientName: string; at: string; packet: PacketView }
  | { kind: 'body_photo'; patientId: string; patientName: string; at: string; photo: MediaView };

router.get('/queue', async (req: Request, res: Response) => {
  try {
    const filter = req.query.filter === 'all' ? 'all' : 'to_review';
    const orgIds = req.orgScope?.organizationIds ?? null;
    if (Array.isArray(orgIds) && orgIds.length === 0) {
      res.json({ filter, rows: [] });
      return;
    }
    const since = new Date(Date.now() - QUEUE_DAYS * DAY_MS);
    const [packets, bodyPhotos] = await Promise.all([
      dischargePhotoRepository.listReviewQueue({ orgIds, since, limit: QUEUE_PACKET_LIMIT, filter }),
      messageMediaRepository.listBodyPhotosForOrgs({ orgIds, since, limit: QUEUE_BODY_PHOTO_LIMIT }),
    ]);
    const patientIds = [...new Set([...packets.map((p) => p.patientId), ...bodyPhotos.map((m) => m.patientId)])];
    const patients = patientIds.length > 0 ? await patientRepository.findByIds(patientIds) : new Map<string, Patient>();
    const visible = (patientId: string) => {
      const patient = patients.get(patientId);
      return Boolean(patient && patientVisibleInScope(req, patient));
    };

    const shownPackets = packets.filter((p) => visible(p.patientId));
    const views = await packetViews(shownPackets);
    const rows: QueueRow[] = [
      ...views.map((packet) => ({
        kind: 'packet' as const,
        patientId: packet.patientId,
        patientName: displayName(patients.get(packet.patientId)),
        at: packet.createdAt,
        packet,
      })),
      ...bodyPhotos
        .filter((m: MessageMedia) => visible(m.patientId))
        .map((m) => {
          const photo = buildMediaView(m);
          return {
            kind: 'body_photo' as const,
            patientId: photo.patientId,
            patientName: displayName(patients.get(photo.patientId)),
            at: photo.receivedAt,
            photo,
          };
        }),
    ];
    rows.sort((a, b) => b.at.localeCompare(a.at));
    res.json({ filter, rows });
  } catch (error) {
    logger.error('Failed to load discharge photo queue', undefined, {
      callflowEvent: 'discharge_photos.route_failed',
      route: 'queue',
      error: errorCode(error),
    });
    res.status(500).json({ error: 'Failed to load patient-sent papers' });
  }
});

// ---------------------------------------------------------------- image

router.get('/media/:mediaId/image', requireClinicalStaff, async (req: Request, res: Response) => {
  const mediaId = req.params.mediaId;
  try {
    const media = await messageMediaRepository.findById(mediaId);
    const patient = media ? await patientRepository.findById(media.patientId) : undefined;
    if (!media || !patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Photo not found' });
      return;
    }

    let image: { buffer: Buffer; contentType: string };
    try {
      const fetched = await fetchTwilioMediaSafely(media.twilioMediaUrl);
      image = await prepareImageForDisplay({ buffer: fetched.buffer, contentType: fetched.contentType });
    } catch (error) {
      const code = errorCode(error);
      logger.warn('Discharge photo image could not be served', {
        callflowEvent: 'discharge_photos.image_failed',
        mediaId: media.id,
        patientId: media.patientId,
        error: code,
      });
      if (error instanceof ImagePrepError && error.code === 'heic_unsupported') {
        res.status(415).json({ error: HEIC_MESSAGE });
        return;
      }
      res.status(502).json({ error: PHOTO_FAILED_MESSAGE });
      return;
    }

    const userAgent = req.get('user-agent');
    await dischargePhotoRepository.recordImageView({
      mediaId: media.id,
      patientId: media.patientId,
      userId: req.user?.id ?? null,
      organizationId: patient.organizationId ?? null,
      ipAddress: req.ip || null,
      userAgent: userAgent ? userAgent.slice(0, USER_AGENT_MAX) : null,
    });

    logger.info('Discharge photo image served', {
      callflowEvent: 'discharge_photos.image_served',
      mediaId: media.id,
      patientId: media.patientId,
      userId: req.user?.id,
    });
    res.status(200);
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Content-Length', String(image.buffer.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    res.send(image.buffer);
  } catch (error) {
    logger.error('Failed to serve discharge photo image', undefined, {
      callflowEvent: 'discharge_photos.route_failed',
      route: 'image',
      mediaId,
      error: errorCode(error),
    });
    if (!res.headersSent) res.status(500).json({ error: PHOTO_FAILED_MESSAGE });
  }
});

// ---------------------------------------------------------------- review

const DECISIONS = ['reviewed', 'corrected', 'rejected'] as const;
type Decision = (typeof DECISIONS)[number];

router.patch('/packets/:id/review', requireClinicalStaff, async (req: Request, res: Response) => {
  try {
    const { decision, note, lines } = (req.body ?? {}) as {
      decision?: unknown;
      note?: unknown;
      lines?: unknown;
    };
    if (!DECISIONS.includes(decision as Decision)) {
      res.status(400).json({ error: 'decision must be "reviewed", "corrected" or "rejected"' });
      return;
    }
    const packet = await dischargePhotoRepository.findById(req.params.id);
    const patient = packet ? await patientRepository.findById(packet.patientId) : undefined;
    if (!packet || !patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Papers not found' });
      return;
    }

    let correctedFacts = null;
    if (decision === 'corrected') {
      const built = factsFromCorrectionLines(
        Array.isArray(lines) ? (lines as Array<{ section: FactSection; text: string }>) : [],
        new Date()
      );
      if (!built.ok) {
        res.status(400).json({
          error: 'Add at least one line, up to 80 lines of at most 300 characters each.',
          code: 'invalid_correction',
        });
        return;
      }
      correctedFacts = built.facts;
    }

    const result = await reviewPacket({
      packetId: packet.id,
      decision: decision as Decision,
      reviewer: { userId: req.user?.id ?? null, name: req.user?.name || 'Care team member' },
      note: typeof note === 'string' && note.trim() ? note.trim().slice(0, REVIEW_NOTE_MAX) : null,
      correctedFacts,
    });
    if (!result.ok) {
      const status =
        result.error === 'not_found'
          ? 404
          : result.error === 'reason_required' || result.error === 'invalid_correction'
            ? 400
            : 409;
      const message =
        result.error === 'not_found'
          ? 'Papers not found'
          : result.error === 'reason_required'
            ? 'Add a short reason to reject these papers.'
            : result.error === 'invalid_correction'
              ? 'Add at least one line, up to 80 lines of at most 300 characters each.'
              : result.error === 'conflict'
                ? 'These papers changed while you were reviewing. Refresh and try again.'
                : `These papers are already ${result.from ?? 'reviewed'}.`;
      res.status(status).json({ error: message, code: result.error });
      return;
    }

    const updated = result.packet;
    const pages = await messageMediaRepository.listPagesForPacket(updated.id);
    emitDischargePhotoUpdate({
      type: 'discharge_photo:update',
      patientId: updated.patientId,
      organizationId: patient.organizationId ?? updated.organizationId ?? null,
      packetId: updated.id,
      status: updated.status,
    });
    logger.info('Discharge photo packet reviewed', {
      callflowEvent: 'discharge_photos.reviewed',
      packetId: updated.id,
      patientId: updated.patientId,
      decision,
      userId: req.user?.id,
    });
    res.json({ packet: buildPacketView(updated, pages) });
  } catch (error) {
    logger.error('Failed to review discharge photo packet', undefined, {
      callflowEvent: 'discharge_photos.route_failed',
      route: 'review',
      packetId: req.params.id,
      error: errorCode(error),
    });
    res.status(500).json({ error: 'Failed to save the review' });
  }
});

export const dischargePhotoRoutes = router;
