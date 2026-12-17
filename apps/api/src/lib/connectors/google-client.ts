/**
 * Google connector client (Consumer Heather, Wave 2.1) — OAuth 2.0 + the thin
 * slice of Gmail and Calendar REST that the agent needs. Built on Node's fetch
 * (no `googleapis` dependency): the surface is six endpoints and this keeps it
 * unit-testable via `fetchImpl` injection.
 *
 * Scopes are minimal by design: gmail.readonly + calendar.events. The account
 * e-mail for "connected as …" comes from Gmail's users/me/profile (covered by
 * gmail.readonly) — no extra userinfo scope.
 *
 * Google Cloud app in TESTING mode: refresh tokens expire after 7 days of
 * non-use; `refreshAccessToken` surfaces that as GoogleAuthError('invalid_grant')
 * so the connection layer can mark the row expired and ask for a reconnect.
 */

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.events',
] as const;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GoogleAuthError extends Error {
  constructor(
    public readonly code: 'invalid_grant' | 'unauthorized' | 'config' | 'http',
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = 'GoogleAuthError';
  }
}

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function loadGoogleOAuthConfig(env: NodeJS.ProcessEnv = process.env): GoogleOAuthConfig | null {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const base = (env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const redirectUri = env.GOOGLE_OAUTH_REDIRECT_URI?.trim() || `${base}/api/consumer/connections/google/callback`;
  return { clientId, clientSecret, redirectUri };
}

export function isGoogleConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return loadGoogleOAuthConfig(env) !== null;
}

/** Consent-screen URL. access_type=offline + prompt=consent so a refresh token is always issued. */
export function buildGoogleAuthUrl(config: GoogleOAuthConfig, state: string, scopes: readonly string[] = GOOGLE_SCOPES): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

export interface GoogleTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date;
  scopes: string[];
}

async function tokenRequest(
  body: Record<string, string>,
  fetchImpl: FetchLike,
  now: Date
): Promise<GoogleTokens> {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = String(json.error ?? '');
    if (err === 'invalid_grant') {
      throw new GoogleAuthError('invalid_grant', String(json.error_description ?? 'invalid_grant'), res.status);
    }
    throw new GoogleAuthError('http', `Google token endpoint ${res.status}: ${err || 'error'}`, res.status);
  }
  const expiresIn = Number(json.expires_in ?? 3600);
  return {
    accessToken: String(json.access_token),
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : null,
    expiresAt: new Date(now.getTime() + Math.max(60, expiresIn - 30) * 1000),
    scopes: typeof json.scope === 'string' ? json.scope.split(' ').filter(Boolean) : [],
  };
}

export async function exchangeCodeForTokens(
  config: GoogleOAuthConfig,
  code: string,
  opts?: { fetchImpl?: FetchLike; now?: Date }
): Promise<GoogleTokens> {
  return tokenRequest(
    {
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      grant_type: 'authorization_code',
    },
    opts?.fetchImpl ?? fetch,
    opts?.now ?? new Date()
  );
}

export async function refreshAccessToken(
  config: GoogleOAuthConfig,
  refreshToken: string,
  opts?: { fetchImpl?: FetchLike; now?: Date }
): Promise<GoogleTokens> {
  const tokens = await tokenRequest(
    {
      refresh_token: refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: 'refresh_token',
    },
    opts?.fetchImpl ?? fetch,
    opts?.now ?? new Date()
  );
  // Google does not re-issue the refresh token on refresh; keep the old one.
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}

export async function revokeToken(token: string, fetchImpl: FetchLike = fetch): Promise<void> {
  await fetchImpl(`${REVOKE_URL}?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Authenticated API helper
// ---------------------------------------------------------------------------

async function apiGet<T>(url: string, accessToken: string, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (res.status === 401) throw new GoogleAuthError('unauthorized', 'Google API 401', 401);
  if (!res.ok) throw new GoogleAuthError('http', `Google API ${res.status} for ${url.split('?')[0]}`, res.status);
  return (await res.json()) as T;
}

async function apiPost<T>(url: string, accessToken: string, body: unknown, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401) throw new GoogleAuthError('unauthorized', 'Google API 401', 401);
  if (!res.ok) throw new GoogleAuthError('http', `Google API ${res.status} for ${url.split('?')[0]}`, res.status);
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Gmail
// ---------------------------------------------------------------------------

export async function getGmailProfile(accessToken: string, fetchImpl: FetchLike = fetch): Promise<{ emailAddress: string }> {
  return apiGet(`${GMAIL_BASE}/profile`, accessToken, fetchImpl);
}

export interface GmailHeaderMap {
  from?: string;
  to?: string;
  subject?: string;
  date?: string;
}

export interface GmailAttachmentRef {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface GmailMessage {
  id: string;
  threadId: string;
  snippet: string;
  internalDate: Date | null;
  headers: GmailHeaderMap;
  /** Best-effort plain text (text/plain preferred; HTML stripped as fallback). */
  bodyText: string;
  attachments: GmailAttachmentRef[];
}

interface RawPart {
  mimeType?: string;
  filename?: string;
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: RawPart[];
  headers?: Array<{ name: string; value: string }>;
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

export function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Pure: walk a Gmail payload tree → text + attachment refs. Exported for tests. */
export function parseGmailPayload(payload: RawPart | undefined): {
  headers: GmailHeaderMap;
  bodyText: string;
  attachments: GmailAttachmentRef[];
} {
  const headers: GmailHeaderMap = {};
  for (const h of payload?.headers ?? []) {
    const key = h.name.toLowerCase();
    if (key === 'from' || key === 'to' || key === 'subject' || key === 'date') headers[key] = h.value;
  }
  let text = '';
  let html = '';
  const attachments: GmailAttachmentRef[] = [];
  const walk = (part: RawPart | undefined) => {
    if (!part) return;
    const mime = (part.mimeType ?? '').toLowerCase();
    if (part.filename && part.body?.attachmentId) {
      attachments.push({
        attachmentId: part.body.attachmentId,
        filename: part.filename,
        mimeType: part.mimeType ?? 'application/octet-stream',
        size: part.body.size ?? 0,
      });
    } else if (mime === 'text/plain' && part.body?.data && !text) {
      text = decodeBase64Url(part.body.data);
    } else if (mime === 'text/html' && part.body?.data && !html) {
      html = decodeBase64Url(part.body.data);
    }
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  const bodyText = (text || (html ? stripHtml(html) : '')).trim();
  return { headers, bodyText, attachments };
}

export async function listGmailMessages(
  accessToken: string,
  opts: { query: string; maxResults?: number },
  fetchImpl: FetchLike = fetch
): Promise<Array<{ id: string; threadId: string }>> {
  const params = new URLSearchParams({ q: opts.query, maxResults: String(opts.maxResults ?? 10) });
  const json = await apiGet<{ messages?: Array<{ id: string; threadId: string }> }>(
    `${GMAIL_BASE}/messages?${params.toString()}`,
    accessToken,
    fetchImpl
  );
  return json.messages ?? [];
}

export async function getGmailMessage(
  accessToken: string,
  id: string,
  fetchImpl: FetchLike = fetch
): Promise<GmailMessage> {
  const raw = await apiGet<{
    id: string;
    threadId: string;
    snippet?: string;
    internalDate?: string;
    payload?: RawPart;
  }>(`${GMAIL_BASE}/messages/${encodeURIComponent(id)}?format=full`, accessToken, fetchImpl);
  const parsed = parseGmailPayload(raw.payload);
  return {
    id: raw.id,
    threadId: raw.threadId,
    snippet: raw.snippet ?? '',
    internalDate: raw.internalDate ? new Date(Number(raw.internalDate)) : null,
    headers: parsed.headers,
    bodyText: parsed.bodyText,
    attachments: parsed.attachments,
  };
}

export async function getGmailAttachment(
  accessToken: string,
  messageId: string,
  attachmentId: string,
  fetchImpl: FetchLike = fetch
): Promise<Buffer> {
  const json = await apiGet<{ data?: string }>(
    `${GMAIL_BASE}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    accessToken,
    fetchImpl
  );
  return Buffer.from((json.data ?? '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

export interface CalendarEvent {
  id: string;
  summary: string;
  start: string; // ISO or date
  end: string;
  location?: string;
  htmlLink?: string;
  status?: string;
}

export async function listCalendarEvents(
  accessToken: string,
  opts: { timeMin: Date; timeMax: Date; maxResults?: number },
  fetchImpl: FetchLike = fetch
): Promise<CalendarEvent[]> {
  const params = new URLSearchParams({
    timeMin: opts.timeMin.toISOString(),
    timeMax: opts.timeMax.toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: String(opts.maxResults ?? 50),
  });
  const json = await apiGet<{
    items?: Array<{
      id: string;
      summary?: string;
      start?: { dateTime?: string; date?: string };
      end?: { dateTime?: string; date?: string };
      location?: string;
      htmlLink?: string;
      status?: string;
    }>;
  }>(`${CALENDAR_BASE}/calendars/primary/events?${params.toString()}`, accessToken, fetchImpl);
  return (json.items ?? [])
    .filter((e) => e.status !== 'cancelled')
    .map((e) => ({
      id: e.id,
      summary: e.summary ?? '(no title)',
      start: e.start?.dateTime ?? e.start?.date ?? '',
      end: e.end?.dateTime ?? e.end?.date ?? '',
      location: e.location,
      htmlLink: e.htmlLink,
      status: e.status,
    }));
}

export async function getFreeBusy(
  accessToken: string,
  opts: { timeMin: Date; timeMax: Date; timeZone?: string },
  fetchImpl: FetchLike = fetch
): Promise<Array<{ start: Date; end: Date }>> {
  const json = await apiPost<{ calendars?: { primary?: { busy?: Array<{ start: string; end: string }> } } }>(
    `${CALENDAR_BASE}/freeBusy`,
    accessToken,
    {
      timeMin: opts.timeMin.toISOString(),
      timeMax: opts.timeMax.toISOString(),
      timeZone: opts.timeZone ?? 'America/New_York',
      items: [{ id: 'primary' }],
    },
    fetchImpl
  );
  return (json.calendars?.primary?.busy ?? []).map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
}

export interface CreateCalendarEventInput {
  summary: string;
  description?: string;
  location?: string;
  start: Date;
  end: Date;
  timeZone?: string;
  attendeeEmail?: string;
  reminderMinutes?: number[];
}

export async function createCalendarEvent(
  accessToken: string,
  input: CreateCalendarEventInput,
  fetchImpl: FetchLike = fetch
): Promise<CalendarEvent> {
  const tz = input.timeZone ?? 'America/New_York';
  const body: Record<string, unknown> = {
    summary: input.summary,
    description: input.description,
    location: input.location,
    start: { dateTime: input.start.toISOString(), timeZone: tz },
    end: { dateTime: input.end.toISOString(), timeZone: tz },
    reminders: {
      useDefault: false,
      overrides: (input.reminderMinutes ?? [24 * 60, 60]).map((minutes) => ({ method: 'popup', minutes })),
    },
  };
  if (input.attendeeEmail) body.attendees = [{ email: input.attendeeEmail }];
  const json = await apiPost<{
    id: string;
    summary?: string;
    start?: { dateTime?: string };
    end?: { dateTime?: string };
    location?: string;
    htmlLink?: string;
    status?: string;
  }>(`${CALENDAR_BASE}/calendars/primary/events`, accessToken, body, fetchImpl);
  return {
    id: json.id,
    summary: json.summary ?? input.summary,
    start: json.start?.dateTime ?? input.start.toISOString(),
    end: json.end?.dateTime ?? input.end.toISOString(),
    location: json.location,
    htmlLink: json.htmlLink,
    status: json.status,
  };
}
