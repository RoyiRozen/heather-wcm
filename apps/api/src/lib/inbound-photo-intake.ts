/**
 * Inbound MMS photo intake (FEATURE_PATIENT_PHOTOS, off by default).
 *
 * The patient texts Heather a photo. Two things can happen to it, and only two:
 *
 *   discharge paperwork -> read with the EXISTING vision OCR path, the same one
 *     an uploaded discharge PDF goes through. This is document reading.
 *
 *   a photo of their body -> stored, acknowledged, handed to a human. Heather
 *     never looks at it and never says anything about how it looks. The bytes
 *     are not sent to any model.
 *
 * Which of the two is decided by `patient-photo-policy.ts` from the PATIENT'S
 * OWN WORDS, never by inspecting the image — see that module for why. When the
 * words do not say, Heather asks.
 *
 * WHAT IS STORED: Twilio's media URL, not the bytes. Fetching it requires
 * account auth, so the URL alone is not a leak, but the image does live on
 * Twilio until someone deletes it there. That is a recorded, reviewable
 * decision (docs/IMPLEMENTATION_READINESS.md), not an oversight; `storedLocator`
 * on the row is where a private-bucket copy will go when that lands.
 *
 * Never throws. This runs inside the inbound SMS webhook, which must always
 * return TwiML — a photo we could not handle must never cost the patient the
 * reply to their text.
 */
import { createLogger } from '../../../../packages/common/src/logger';
import { messageMediaRepository } from '../../../../packages/storage/src/repositories/message-media-repository';
import {
  decidePhotoAction,
  type PatientPhotoAction,
} from '../../../../packages/triage/src/patient-photo-policy';
import { isFeatureEnabled } from './feature-flags';
import { fetchTwilioMediaSafely } from './discharge-photos/media-fetch';

const logger = createLogger('inbound-photo-intake');

/** One attachment as Twilio posts it (MediaUrl0 / MediaContentType0 / ...). */
export interface InboundMediaItem {
  index: number;
  url: string;
  contentType: string;
}

/**
 * Pull the media fields off a Twilio inbound-SMS body.
 *
 * Twilio sends `NumMedia` as a STRING, and `MediaUrl{i}` / `MediaContentType{i}`
 * per attachment. Anything malformed is skipped rather than throwing — a
 * surprising payload must not break the reply.
 */
export function parseTwilioMedia(body: Record<string, unknown>): InboundMediaItem[] {
  const declared = Number.parseInt(String(body.NumMedia ?? '0'), 10);
  if (!Number.isFinite(declared) || declared <= 0) return [];

  // Bound the loop by what Twilio says AND by a hard ceiling, so a spoofed
  // NumMedia cannot make us iterate indefinitely.
  const count = Math.min(declared, 10);
  const items: InboundMediaItem[] = [];
  for (let index = 0; index < count; index += 1) {
    const url = body[`MediaUrl${index}`];
    const contentType = body[`MediaContentType${index}`];
    if (typeof url !== 'string' || !url.trim()) continue;
    items.push({
      index,
      url: url.trim(),
      contentType: typeof contentType === 'string' ? contentType.trim() : '',
    });
  }
  return items;
}

export interface PhotoIntakeResult {
  /** Rows written. */
  stored: number;
  /** The action for the FIRST usable attachment; drives Heather's reply. */
  action: PatientPhotoAction | null;
  /** Text read off a discharge photo, ready to be used as context. */
  extractedText: string | null;
}

export type IntakeRowKind = 'discharge_document' | 'wound_or_site' | 'unclassified';

const EMPTY: PhotoIntakeResult = { stored: 0, action: null, extractedText: null };

/**
 * Record every attachment on one inbound message and decide what to do.
 *
 * `extractDocumentText` is injected so the webhook wiring and the tests share
 * one code path and no test ever reaches a model.
 */
export async function intakeInboundPhotos(args: {
  patientId: string;
  messageId: string;
  twilioMessageSid?: string | null;
  media: InboundMediaItem[];
  caption?: string | null;
  expectingDocument?: boolean;
  language?: 'en' | 'es';
  deps?: {
    extractDocumentText?: (item: InboundMediaItem) => Promise<string>;
  };
  /**
   * FEATURE_DISCHARGE_PHOTOS: record the rows and run no OCR. Document rows
   * stay `pending` for the background worker. Absent = today's behavior.
   */
  deferExtraction?: boolean;
  /** Called for every row recorded (id, kind, index). Never breaks intake. */
  onRow?: (row: { id: string; kind: IntakeRowKind; mediaIndex: number }) => void | Promise<void>;
}): Promise<PhotoIntakeResult> {
  if (!isFeatureEnabled('FEATURE_PATIENT_PHOTOS')) return EMPTY;
  if (!args.patientId || !args.messageId || args.media.length === 0) return EMPTY;

  let firstAction: PatientPhotoAction | null = null;
  let extractedText: string | null = null;
  let stored = 0;

  for (const item of args.media) {
    const action = decidePhotoAction({
      contentType: item.contentType,
      caption: args.caption,
      expectingDocument: args.expectingDocument,
      language: args.language,
    });
    firstAction ??= action;

    const kind: IntakeRowKind =
      action.kind === 'extract_document'
        ? 'discharge_document'
        : action.kind === 'route_to_care_team'
          ? 'wound_or_site'
          : 'unclassified';

    let row: { id: string } | null = null;
    try {
      row = await messageMediaRepository.record({
        messageId: args.messageId,
        patientId: args.patientId,
        mediaIndex: item.index,
        twilioMediaUrl: item.url,
        contentType: item.contentType || 'application/octet-stream',
        twilioMessageSid: args.twilioMessageSid ?? null,
        kind,
        // A body photo is never read, so its extraction is `skipped` rather
        // than `pending` -- nothing should later pick it up as unprocessed.
        extractionStatus: kind === 'discharge_document' ? 'pending' : 'skipped',
        // Routing to a human is the whole handling for a body photo, and it
        // happens at intake so nothing has to remember to do it later.
        routedToCareTeamAt: kind === 'wound_or_site' ? new Date() : null,
      });
      stored += 1;
    } catch (error) {
      logger.error('Failed to record inbound media', error, {
        patientId: args.patientId,
        messageId: args.messageId,
        mediaIndex: item.index,
      });
      continue;
    }

    if (row && args.onRow) {
      try {
        await args.onRow({ id: row.id, kind, mediaIndex: item.index });
      } catch (error) {
        logger.warn('Inbound media row callback failed', {
          callflowEvent: 'discharge_photos.intake_row_callback_failed',
          patientId: args.patientId,
          mediaIndex: item.index,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }

    if (action.kind !== 'extract_document' || !row) continue;
    // FEATURE_DISCHARGE_PHOTOS: the background worker reads it (row stays pending).
    if (args.deferExtraction) continue;

    // Document path only. A wound photo never reaches this code.
    const extract = args.deps?.extractDocumentText;
    if (!extract) {
      await messageMediaRepository
        .setExtraction(row.id, {
          extractionStatus: 'failed',
          extractionError: 'No document extractor configured.',
        })
        .catch(() => undefined);
      continue;
    }

    try {
      const text = await extract(item);
      const trimmed = text.trim();
      if (!trimmed) {
        await messageMediaRepository.setExtraction(row.id, {
          extractionStatus: 'failed',
          extractionError: 'No text could be read from the photo.',
        });
        continue;
      }
      await messageMediaRepository.setExtraction(row.id, {
        extractionStatus: 'succeeded',
        extractedText: trimmed,
      });
      extractedText ??= trimmed;
    } catch (error) {
      // An honest failure state, so the UI can say "we couldn't read it"
      // instead of showing an empty document that looks processed.
      await messageMediaRepository
        .setExtraction(row.id, {
          extractionStatus: 'failed',
          extractionError: error instanceof Error ? error.message : String(error),
        })
        .catch(() => undefined);
      logger.warn('Discharge photo extraction failed', {
        patientId: args.patientId,
        mediaIndex: item.index,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { stored, action: firstAction, extractedText };
}

/**
 * Fetch one Twilio-hosted media item.
 *
 * Delegates to `fetchTwilioMediaSafely` (FEATURE_DISCHARGE_PHOTOS, plan 3.6):
 * the URL is checked against the Twilio allow-list BEFORE any credential is
 * attached, redirects never carry Authorization, and the body is capped at
 * MAX_PHOTO_BYTES with a 15 s timeout. Same exported signature as before.
 */
export async function fetchTwilioMedia(
  item: InboundMediaItem
): Promise<{ buffer: Buffer; contentType: string }> {
  const fetched = await fetchTwilioMediaSafely(item.url);
  return {
    buffer: fetched.buffer,
    contentType: fetched.contentType || item.contentType,
  };
}
