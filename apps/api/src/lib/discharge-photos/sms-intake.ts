/**
 * FEATURE_DISCHARGE_PHOTOS: the helpers routes/webhooks.ts calls on the SMS
 * lane (plan 3.7). The webhook stays small; the logic lives here.
 *
 * Pure helpers take plain data; the others take `ports` (memory ports in tests
 * and the simulation) and never throw. Packet writes go through state.ts only.
 * Logs carry ids, counts and fixed codes only: never the caption, page text,
 * a name, a phone number or a media URL.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { Patient } from '../../../../../packages/storage/src/schema';
import { COPY, DIRECTIVE_SUFFIX, toLanguage } from '../../../../../packages/triage/src/discharge-photos/copy';
import {
  isDischargePhotosEnabled,
  isDischargePhotosLanePatient,
  isLiveCallEnabled,
  isYesKeyword,
} from '../../../../../packages/triage/src/discharge-photos/eligibility';
import { attachPhotoPage, claimAck, openPhotoRequest } from '../../../../../packages/triage/src/discharge-photos/state';
import {
  CAPTION_QUESTION_MAX_CHARS,
  UNCLASSIFIED_ANSWER_WINDOW_MS,
  YES_ANSWER_WINDOW_MS,
  type DischargePhotoPacket,
  type DischargePhotoPorts,
  type GetDischargePhotoFactsResult,
} from '../../../../../packages/triage/src/discharge-photos/types';
import {
  classifyPhotoFromPatientWords,
  decidePhotoAction,
  woundPhotoAcknowledgement,
  type PatientPhotoAction,
} from '../../../../../packages/triage/src/patient-photo-policy';
import { notifyDischargePhotoOutcome, raiseDischargePhotoCareTeamItem } from './care-team';

const logger = createLogger('discharge-photos');

type LanePatient = Pick<Patient, 'id' | 'organizationId' | 'language'>;

/** How many packets the SMS lane reads (newest first). */
const LANE_PACKET_LIMIT = 5;

async function resolvePorts(ports?: Partial<DischargePhotoPorts>): Promise<DischargePhotoPorts> {
  const { resolveDischargePhotoPorts } = await import('./ports');
  return resolveDischargePhotoPorts(ports);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function ms(d: Date | string | null | undefined): number | null {
  if (d === null || d === undefined) return null;
  const t = d instanceof Date ? d.getTime() : Date.parse(d);
  return Number.isFinite(t) ? t : null;
}

// ============================================================================
// Step 1: a "Yes" that answers Heather's ask
// ============================================================================

// The YES/Y/CONFIRM test lives with the lane rules (the signature middleware reads it too).
export { isYesKeyword };

/**
 * Pure. Skip the YES/Y/CONFIRM enrollment reply when the patient is on the
 * lane AND either this message has media, or their newest packet is
 * `requested` within the last 30 minutes (the "Yes" answers Heather's ask).
 */
export function shouldBypassYesKeyword(i: {
  body: string;
  hasMedia: boolean;
  inLane: boolean;
  packets: DischargePhotoPacket[];
  now: Date;
}): boolean {
  if (!i.inLane) return false;
  if (i.hasMedia) return true;
  if (!isYesKeyword(i.body)) return false;
  const newest = i.packets[0];
  if (!newest || newest.status !== 'requested') return false;
  const requestedAt = ms(newest.requestedAt) ?? ms(newest.createdAt);
  if (requestedAt === null) return false;
  const age = i.now.getTime() - requestedAt;
  return age >= 0 && age <= YES_ANSWER_WINDOW_MS;
}

/** The SMS_ASK texts (English and Spanish). */
export function smsAskTexts(): string[] {
  return [COPY.en.SMS_ASK, COPY.es.SMS_ASK];
}

/** Pure. True when the text contains the SMS_ASK sentence in either language. */
export function textContainsSmsAsk(text: string | null | undefined): boolean {
  if (typeof text !== 'string' || !text) return false;
  return smsAskTexts().some((ask) => text.includes(ask));
}

/**
 * The webhook's pre-check before the YES branch. Flag first (no I/O when off);
 * never throws (false on any error, so today's YES reply runs).
 */
export async function shouldBypassYesForPatient(
  i: { patient: Pick<Patient, 'id' | 'organizationId' | 'optOutAt' | 'language' | 'caseContext'> | null | undefined; body: string; hasMedia: boolean },
  ports?: Partial<DischargePhotoPorts>
): Promise<boolean> {
  if (!isDischargePhotosEnabled() || !i.patient) return false;
  try {
    const p = await resolvePorts(ports);
    const inLane = await isDischargePhotosLanePatient(i.patient, p);
    if (!inLane) return false;
    const now = p.now();
    const packets = i.hasMedia ? [] : await p.packets.listForPatient(i.patient.id, { limit: LANE_PACKET_LIMIT });
    let bypass = shouldBypassYesKeyword({ body: i.body, hasMedia: i.hasMedia, inLane, packets, now });
    let byAskText = false;
    // Heather may have asked "are your papers handy?" without calling the tool
    // (no packet). A "Yes" within 30 minutes of that exact ask still answers it.
    // Looked up only for a YES-word body on the lane.
    if (!bypass && !i.hasMedia && isYesKeyword(i.body)) {
      const last = await p.messages.latestOutbound(i.patient.id, new Date(now.getTime() - YES_ANSWER_WINDOW_MS));
      byAskText = textContainsSmsAsk(last?.content);
      bypass = byAskText;
    }
    if (bypass) {
      logger.info('YES keyword passed to Heather (photo lane)', {
        callflowEvent: 'discharge_photos.yes_bypass',
        patientId: i.patient.id,
        hasMedia: i.hasMedia,
        byAskText,
      });
    }
    return bypass;
  } catch (error) {
    logger.warn('YES bypass check failed', {
      callflowEvent: 'discharge_photos.yes_bypass_failed',
      patientId: i.patient.id,
      error: errorName(error),
    });
    return false;
  }
}

// ============================================================================
// Step 6: does the caption need a real reply?
// ============================================================================

const URGENT_EN = new Set([
  'pain',
  'hurt',
  'chest',
  'breath',
  'breathing',
  'bleed',
  'bleeding',
  'fever',
  'dizzy',
  'faint',
  'swelling',
  'swollen',
  'worse',
  'vomit',
  'emergency',
  '911',
  'help',
]);

const URGENT_ES = new Set([
  'dolor',
  'pecho',
  'respirar',
  'sangre',
  'sangrado',
  'fiebre',
  'mareo',
  'desmayo',
  'hinchazon',
  'hinchado',
  'peor',
  'vomito',
  'emergencia',
  'ayuda',
]);

function captionWords(caption: string): string[] {
  return caption
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

/**
 * Pure. True when the trimmed caption has a "?", more than 12 words, or an
 * urgent word in English or Spanish (accent-stripped).
 */
export function captionNeedsConversation(caption: string | null | undefined): boolean {
  const trimmed = String(caption ?? '').trim();
  if (!trimmed) return false;
  if (trimmed.includes('?')) return true;
  if (trimmed.split(/\s+/).length > 12) return true;
  return captionWords(trimmed).some((w) => URGENT_EN.has(w) || URGENT_ES.has(w));
}

// ============================================================================
// Step 3: webhook retries
// ============================================================================

/** True when rows already exist for this MessageSid (a Twilio retry). Never throws (false). */
export async function isRetryDelivery(
  i: { twilioSid: string | null | undefined },
  ports?: Partial<DischargePhotoPorts>
): Promise<boolean> {
  if (!i.twilioSid) return false;
  try {
    const p = await resolvePorts(ports);
    const rows = await p.media.findByTwilioSid(i.twilioSid);
    return rows.length > 0;
  } catch (error) {
    logger.warn('Retry check failed', { callflowEvent: 'discharge_photos.retry_check_failed', error: errorName(error) });
    return false;
  }
}

/** The patient's newest packets, or [] on any error. */
export async function loadLanePackets(
  patientId: string,
  ports?: Partial<DischargePhotoPorts>
): Promise<DischargePhotoPacket[]> {
  try {
    const p = await resolvePorts(ports);
    return await p.packets.listForPatient(patientId, { limit: LANE_PACKET_LIMIT });
  } catch (error) {
    logger.warn('Packets could not be read', {
      callflowEvent: 'discharge_photos.packets_read_failed',
      patientId,
      error: errorName(error),
    });
    return [];
  }
}

// ============================================================================
// Step 4: attach document pages
// ============================================================================

/** The caption saved as the packet's question: only when it asks one, capped at 300 chars. */
export function captionQuestion(caption: string | null | undefined): string | null {
  const trimmed = String(caption ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed.includes('?')) return null;
  return trimmed.slice(0, CAPTION_QUESTION_MAX_CHARS);
}

export interface AttachDocumentPagesResult {
  /** The packet the pages went to (the last one that attached), or null. */
  packetId: string | null;
  attached: number;
  overLimit: number;
  /** At least one page attached and every attached page is over a limit. */
  allOverLimit: boolean;
}

/** Attach each document row to a packet (state.ts). Never throws. */
export async function attachDocumentPages(
  i: { patient: Pick<Patient, 'id' | 'organizationId'>; rows: Array<{ id: string }>; caption: string | null | undefined; now?: Date },
  ports?: Partial<DischargePhotoPorts>
): Promise<AttachDocumentPagesResult> {
  const result: AttachDocumentPagesResult = { packetId: null, attached: 0, overLimit: 0, allOverLimit: false };
  if (i.rows.length === 0) return result;
  const question = captionQuestion(i.caption);
  try {
    const p = await resolvePorts(ports);
    for (const row of i.rows) {
      const attached = await attachPhotoPage(
        {
          patientId: i.patient.id,
          organizationId: i.patient.organizationId ?? null,
          mediaId: row.id,
          caption: question,
        },
        p
      ).catch(() => ({ ok: false as const, reason: 'error' }));
      if (!attached.ok) {
        logger.warn('Discharge photo page not attached', {
          callflowEvent: 'discharge_photos.page_not_attached',
          patientId: i.patient.id,
          mediaId: row.id,
          reason: attached.reason,
        });
        // A page with no packet would sit `pending` forever: mark it failed so
        // the row is honest. The message itself falls back to the normal reply.
        await p.media
          .setPageRead(row.id, { extractionStatus: 'failed', extractionError: 'attach_failed' })
          .catch((error: unknown) => {
            logger.warn('Unattached page could not be marked failed', {
              callflowEvent: 'discharge_photos.attach_fail_mark_failed',
              patientId: i.patient.id,
              mediaId: row.id,
              error: errorName(error),
            });
          });
        continue;
      }
      result.packetId = attached.packet.id;
      result.attached += 1;
      if (attached.overLimit) result.overLimit += 1;
    }
  } catch (error) {
    logger.warn('Discharge photo pages could not be attached', {
      callflowEvent: 'discharge_photos.attach_failed',
      patientId: i.patient.id,
      error: errorName(error),
    });
  }
  result.allOverLimit = result.attached > 0 && result.overLimit === result.attached;
  logger.info('Discharge photo pages attached', {
    callflowEvent: 'discharge_photos.pages_attached',
    patientId: i.patient.id,
    packetId: result.packetId,
    attached: result.attached,
    overLimit: result.overLimit,
  });
  return result;
}

// ============================================================================
// Step 5: the short acknowledgement
// ============================================================================

/**
 * Claim the ack (2-minute throttle) and pick its words: OVER_LIMIT when every
 * page was over a limit, else ACK_ON_CALL when the patient is on a live call
 * (and DISCHARGE_PHOTOS_LIVE_CALL is not false), else ACK_READING. null when
 * the claim was lost (another ack went out within 2 minutes). Never throws.
 */
export async function claimAckText(
  i: { patient: LanePatient; packetId: string; allOverLimit: boolean; now?: Date },
  ports?: Partial<DischargePhotoPorts>
): Promise<string | null> {
  try {
    const p = await resolvePorts(ports);
    const claimed = await claimAck(i.packetId, p);
    if (!claimed) {
      logger.info('Discharge photo ack already sent recently', {
        callflowEvent: 'discharge_photos.ack_throttled',
        patientId: i.patient.id,
        packetId: i.packetId,
      });
      return null;
    }
    const language = toLanguage(i.patient.language);
    if (i.allOverLimit) return COPY[language].OVER_LIMIT;
    if (isLiveCallEnabled()) {
      const live = await p.sessions.findActiveForPatient(i.patient.id).catch(() => null);
      if (live) return COPY[language].ACK_ON_CALL;
    }
    return COPY[language].ACK_READING;
  } catch (error) {
    logger.warn('Discharge photo ack claim failed', {
      callflowEvent: 'discharge_photos.ack_claim_failed',
      patientId: i.patient.id,
      packetId: i.packetId,
      error: errorName(error),
    });
    return null;
  }
}

// ============================================================================
// Step 7: a body photo goes to a person
// ============================================================================

/** The `body_photo` care-team item and the bell notification. Never throws. */
export async function raiseBodyPhotoItem(
  i: { patient: Pick<Patient, 'id' | 'organizationId'>; mediaId: string },
  ports?: Partial<DischargePhotoPorts>
): Promise<string | null> {
  const organizationId = i.patient.organizationId ?? null;
  let itemId: string | null = null;
  try {
    itemId = await raiseDischargePhotoCareTeamItem(
      { patientId: i.patient.id, organizationId, mediaId: i.mediaId, reason: 'body_photo' },
      ports
    );
  } catch (error) {
    logger.warn('Body photo care-team item failed', {
      callflowEvent: 'discharge_photos.body_photo_item_failed',
      patientId: i.patient.id,
      mediaId: i.mediaId,
      error: errorName(error),
    });
  }
  try {
    await notifyDischargePhotoOutcome(
      { patientId: i.patient.id, organizationId, mediaId: i.mediaId, status: 'body_photo' },
      ports
    );
  } catch (error) {
    logger.warn('Body photo notification failed', {
      callflowEvent: 'discharge_photos.body_photo_notify_failed',
      patientId: i.patient.id,
      mediaId: i.mediaId,
      error: errorName(error),
    });
  }
  try {
    const p = await resolvePorts(ports);
    p.emit({ type: 'discharge_photo:update', patientId: i.patient.id, organizationId, packetId: null, status: 'body_photo' });
  } catch {
    // The dashboard also polls.
  }
  return itemId;
}

// ============================================================================
// Step 8: the answer to "what does this show?"
// ============================================================================

/** The exact ask_what_it_is texts (English and Spanish). */
export function askWhatItIsTexts(): string[] {
  return (['en', 'es'] as const).flatMap((language) => {
    const action = decidePhotoAction({ contentType: 'image/jpeg', caption: '', language });
    return action.kind === 'ask_what_it_is' ? [action.patientMessage] : [];
  });
}

export interface AskWhatItIsMatch {
  patient: LanePatient;
  mediaId: string;
  kind: ReturnType<typeof classifyPhotoFromPatientWords>;
}

/**
 * A text with no media that answers Heather's "what does this show?" about an
 * unclassified photo from the last 30 minutes. null otherwise. Never throws.
 */
export async function matchAskWhatItIsReply(
  i: { patient: LanePatient; body: string; hasMedia: boolean; now?: Date },
  ports?: Partial<DischargePhotoPorts>
): Promise<AskWhatItIsMatch | null> {
  if (i.hasMedia || !String(i.body ?? '').trim()) return null;
  try {
    const p = await resolvePorts(ports);
    const now = i.now ?? p.now();
    const since = new Date(now.getTime() - UNCLASSIFIED_ANSWER_WINDOW_MS);
    const row = await p.media.latestUnclassifiedForPatient(i.patient.id, since);
    if (!row) return null;
    const last = await p.messages.latestOutbound(i.patient.id, since);
    if (!last || !askWhatItIsTexts().includes(last.content)) return null;
    return {
      patient: { id: i.patient.id, organizationId: i.patient.organizationId ?? null, language: i.patient.language ?? null },
      mediaId: row.id,
      kind: classifyPhotoFromPatientWords({ caption: i.body }),
    };
  } catch (error) {
    logger.warn('What-does-this-show check failed', {
      callflowEvent: 'discharge_photos.ask_reply_check_failed',
      patientId: i.patient.id,
      error: errorName(error),
    });
    return null;
  }
}

export type AskWhatItIsOutcome =
  | { kind: 'discharge_document'; attach: AttachDocumentPagesResult }
  | { kind: 'wound_or_site'; overrideAction: PatientPhotoAction }
  | { kind: 'other' };

/**
 * Reclassify the earlier photo from the patient's answer: paperwork is queued
 * for reading and attached to a packet; a body photo goes to a person (and the
 * webhook replies with the fixed body-photo text). Never throws.
 */
export async function applyAskWhatItIsReply(
  match: AskWhatItIsMatch,
  ports?: Partial<DischargePhotoPorts>
): Promise<AskWhatItIsOutcome> {
  const i = { patient: match.patient };
  try {
    const p = await resolvePorts(ports);
    if (match.kind === 'discharge_document') {
      const moved = await p.media.reclassify(match.mediaId, 'unclassified', 'discharge_document');
      if (!moved) return { kind: 'other' };
      const attach = await attachDocumentPages({ patient: i.patient, rows: [{ id: match.mediaId }], caption: null }, p);
      logger.info('Earlier photo reclassified as paperwork', {
        callflowEvent: 'discharge_photos.reclassified_document',
        patientId: i.patient.id,
        mediaId: match.mediaId,
        packetId: attach.packetId,
      });
      return { kind: 'discharge_document', attach };
    }
    if (match.kind === 'wound_or_site') {
      const moved = await p.media.reclassify(match.mediaId, 'unclassified', 'wound_or_site');
      if (moved) await raiseBodyPhotoItem({ patient: i.patient, mediaId: match.mediaId }, p);
      logger.info('Earlier photo reclassified as a body photo', {
        callflowEvent: 'discharge_photos.reclassified_body_photo',
        patientId: i.patient.id,
        mediaId: match.mediaId,
        moved,
      });
      const language = toLanguage(i.patient.language);
      return {
        kind: 'wound_or_site',
        overrideAction: {
          kind: 'route_to_care_team',
          reason: 'The patient said the earlier photo is of their body; Heather does not assess images.',
          patientMessage: woundPhotoAcknowledgement(language),
        },
      };
    }
    return { kind: 'other' };
  } catch (error) {
    logger.warn('What-does-this-show answer could not be applied', {
      callflowEvent: 'discharge_photos.ask_reply_failed',
      patientId: i.patient.id,
      mediaId: match.mediaId,
      error: errorName(error),
    });
    return { kind: 'other' };
  }
}

// ============================================================================
// Step 9b: Heather asked by text without calling request_discharge_photo
// ============================================================================

/**
 * When the reply the patient got contains SMS_ASK (either language) and
 * request_discharge_photo was not called this turn, open the request anyway,
 * so the photo that follows is read as paperwork and a "Yes" answers it.
 * Returns true when a request was opened. Never throws; logs ids only.
 */
export async function openRequestIfAskedWithoutTool(
  i: { patient: Pick<Patient, 'id' | 'organizationId'>; replyText: string | null | undefined; requestToolCalled: boolean },
  ports?: Partial<DischargePhotoPorts>
): Promise<boolean> {
  if (i.requestToolCalled || !textContainsSmsAsk(i.replyText)) return false;
  try {
    const p = await resolvePorts(ports);
    const opened = await openPhotoRequest(
      { channel: 'sms', patientId: i.patient.id, organizationId: i.patient.organizationId ?? null },
      p
    );
    logger.info('Photo request opened from the text ask', {
      callflowEvent: 'discharge_photos.request_from_ask_text',
      patientId: i.patient.id,
      packetId: opened.ok ? opened.packet.id : null,
      recorded: opened.ok,
    });
    return opened.ok;
  } catch (error) {
    logger.warn('Photo request from the text ask failed', {
      callflowEvent: 'discharge_photos.request_from_ask_text_failed',
      patientId: i.patient.id,
      error: errorName(error),
    });
    return false;
  }
}

// ============================================================================
// Kicking the worker
// ============================================================================

/** Start a background pass for this patient (real: kickDischargePhotoWork). Never throws. */
export async function kickPhotoWork(patientId: string, ports?: Partial<DischargePhotoPorts>): Promise<void> {
  try {
    const p = await resolvePorts(ports);
    p.kick(patientId);
  } catch (error) {
    logger.warn('Discharge photo kick failed', {
      callflowEvent: 'discharge_photos.kick_failed',
      patientId,
      error: errorName(error),
    });
  }
}

// ============================================================================
// Step 9: verified quotes for the guardrails
// ============================================================================

const DIRECTIVE_SUFFIXES: string[] = Object.values(DIRECTIVE_SUFFIX.en).filter((s) => s.length > 0);

function withoutDirectiveSuffix(text: string): string {
  for (const suffix of DIRECTIVE_SUFFIXES) {
    if (text.endsWith(` ${suffix}`)) return text.slice(0, -(suffix.length + 1));
  }
  return text;
}

/**
 * Pure. The entry texts of every `ok` get_discharge_photo_facts result in this
 * turn (overview counts excluded), without the directive suffix the handler
 * adds, deduplicated. These passed the page-text check, so they are the
 * patient's own paperwork word for word.
 */
export function collectVerifiedQuotes(toolResults: ReadonlyArray<GetDischargePhotoFactsResult | unknown>): string[] {
  const quotes: string[] = [];
  const seen = new Set<string>();
  for (const result of toolResults) {
    if (!result || typeof result !== 'object') continue;
    const r = result as Partial<Extract<GetDischargePhotoFactsResult, { status: 'ok' }>>;
    if (r.status !== 'ok' || r.section === 'overview' || !Array.isArray(r.entries)) continue;
    for (const entry of r.entries) {
      if (!entry || typeof entry.text !== 'string') continue;
      const quote = withoutDirectiveSuffix(entry.text).trim();
      if (!quote || seen.has(quote)) continue;
      seen.add(quote);
      quotes.push(quote);
    }
  }
  return quotes;
}
