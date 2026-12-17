/**
 * Heather's contact card (CTP #3 Block 6.2, 2026-09-05).
 *
 * Jeanette solved her own screening problem on Aug 21 by saving Heather's
 * number as a contact — a screened call from a known contact rings through —
 * and then said the obvious next thing: "this is something the medics can help
 * while they're in the home."
 *
 * So the fix is not to ask patients to add a contact. It is to put the card in
 * front of them at the two moments they will act on it: during the home visit,
 * where a medic can hold the phone, and right after a screened call that
 * failed, when the reason is fresh.
 *
 * PHI posture: the vCard contains NOTHING about the patient. It is Heather's
 * name and the org's outbound number, served from a public origin and
 * cacheable. The card is the same for every patient in an org, which is
 * precisely why it can be a public URL and a QR code on a screen.
 *
 * Pure — the caller serves and sends.
 */

export interface ContactCardConfig {
  /** Display name, from HEATHER_CALLER_DISPLAY_NAME or an org override. */
  displayName: string;
  /** The org's outbound Twilio number, E.164. */
  phone: string;
  organizationName?: string | null;
}

/**
 * vCard 3.0 — the version iOS and Android both import without complaint.
 *
 * CRLF line endings are not a style choice: RFC 2426 requires them, and iOS
 * silently refuses a card that uses bare LF.
 */
export function buildVCard(config: ContactCardConfig): string {
  const lines = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `FN:${escapeVCardValue(config.displayName)}`,
    `N:${escapeVCardValue(config.displayName)};;;;`,
    config.organizationName ? `ORG:${escapeVCardValue(config.organizationName)}` : null,
    `TEL;TYPE=WORK,VOICE:${config.phone}`,
    'NOTE:Saves Heather\'s calls from being screened.',
    'END:VCARD',
  ].filter(Boolean);
  return `${lines.join('\r\n')}\r\n`;
}

/** vCard escaping: commas, semicolons, and backslashes are structural. */
function escapeVCardValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/,/g, '\\,').replace(/;/g, '\\;');
}

export const VCARD_CONTENT_TYPE = 'text/vcard; charset=utf-8';

/** The public URL the QR encodes and the MMS attaches. No PHI, so no token. */
export function buildContactCardUrl(publicOrigin: string, orgSlug?: string | null): string | null {
  const origin = (publicOrigin ?? '').trim().replace(/\/+$/, '');
  if (!origin) return null;
  return orgSlug?.trim()
    ? `${origin}/contact/${encodeURIComponent(orgSlug.trim())}.vcf`
    : `${origin}/contact/heather.vcf`;
}

/** The message body. Says WHY, because "save this number" alone gets ignored. */
export function buildContactCardMessage(
  config: { organizationName?: string | null },
  language: 'en' | 'es' = 'en'
): string {
  const org = config.organizationName?.trim() || 'your care team';
  return language === 'es'
    ? `Soy Heather, de ${org}. Toque la tarjeta para guardar mi número y que mis llamadas le lleguen.`
    : `This is Heather from ${org}. Tap the card to save my number so my calls come through.`;
}

/** Once per day per patient. A contact card twice is spam. */
export const CONTACT_CARD_MIN_INTERVAL_HOURS = 24;

export type ContactCardTrigger = 'enrollment' | 'screened_no_answer' | 'manual';

export interface ContactCardSendDecision {
  send: boolean;
  reason: string;
}

export function decideContactCardSend(input: {
  trigger: ContactCardTrigger;
  enabled: boolean;
  publicOriginConfigured: boolean;
  lastSentAt: Date | string | null;
  now: Date;
}): ContactCardSendDecision {
  if (!input.enabled) return { send: false, reason: 'feature_off' };
  if (!input.publicOriginConfigured) {
    // Sending a link to an origin we do not serve would be worse than silence.
    return { send: false, reason: 'public_origin_not_configured' };
  }
  if (input.lastSentAt) {
    const last = new Date(input.lastSentAt).getTime();
    if (
      !Number.isNaN(last) &&
      input.now.getTime() - last < CONTACT_CARD_MIN_INTERVAL_HOURS * 60 * 60 * 1000
    ) {
      return { send: false, reason: 'rate_limited_24h' };
    }
  }
  return { send: true, reason: input.trigger };
}

/**
 * MMS first (the card imports with one tap), SMS+link as the fallback.
 *
 * Carriers reject media unpredictably and some patients are on plans without
 * MMS at all; a link still works everywhere, so the fallback is not an error
 * path but an expected one.
 */
export interface ContactCardDelivery {
  channel: 'mms' | 'sms';
  body: string;
  mediaUrl?: string;
}

export function buildContactCardDelivery(input: {
  cardUrl: string;
  organizationName?: string | null;
  language?: 'en' | 'es';
  mmsFailed?: boolean;
}): ContactCardDelivery {
  const body = buildContactCardMessage(
    { organizationName: input.organizationName },
    input.language ?? 'en'
  );
  if (input.mmsFailed) {
    return { channel: 'sms', body: `${body} ${input.cardUrl}` };
  }
  return { channel: 'mms', body, mediaUrl: input.cardUrl };
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isContactCardEnabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.FEATURE_CONTACT_CARD || '').trim().toLowerCase());
}

export function getHeatherCallerDisplayName(): string {
  const raw = (process.env.HEATHER_CALLER_DISPLAY_NAME || '').trim().replace(/^"|"$/g, '');
  return raw || 'Heather, Weill Cornell CTP';
}

export function getPublicApiOrigin(): string {
  return (process.env.PUBLIC_API_ORIGIN || '').trim();
}
