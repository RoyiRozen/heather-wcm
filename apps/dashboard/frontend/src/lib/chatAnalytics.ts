import posthog from 'posthog-js';

type AnalyticsPrimitive = string | number | boolean | null | undefined;

export type ChatAnalyticsProperties = Record<
  string,
  AnalyticsPrimitive | AnalyticsPrimitive[]
>;

interface ChatAnalyticsIdentity {
  distinctId: string;
  visitorId: string;
  isAuthenticated: boolean;
  userRole?: string;
  retention?: ChatVisitorRetentionSnapshot;
}

interface ChatVisitorRetentionRecord {
  firstSeenAt: string;
  lastSeenAt: string;
  visitCount: number;
}

export interface ChatVisitorRetentionSnapshot extends ChatVisitorRetentionRecord {
  previousLastSeenAt: string | null;
  isReturningVisitor: boolean;
  hoursSinceLastVisit: number | null;
  daysSinceLastVisit: number | null;
}

const POSTHOG_KEY =
  import.meta.env.VITE_PUBLIC_POSTHOG_KEY || import.meta.env.VITE_POSTHOG_KEY;
const POSTHOG_HOST =
  import.meta.env.VITE_PUBLIC_POSTHOG_HOST ||
  import.meta.env.VITE_POSTHOG_HOST ||
  'https://us.i.posthog.com';
const CAPTURE_IN_DEV = import.meta.env.VITE_POSTHOG_CAPTURE_DEV === 'true';
const INCLUDE_MESSAGE_TEXT =
  import.meta.env.VITE_CHAT_ANALYTICS_INCLUDE_MESSAGE_TEXT === 'true';
const CHAT_URL_ALLOWLIST = [/\/chat(\/|$)/];
const CHAT_RETENTION_STORAGE_PREFIX = 'heather_chat_retention:';

let initialized = false;

function canCaptureAnalytics() {
  if (!POSTHOG_KEY) {
    return false;
  }

  if (import.meta.env.DEV && !CAPTURE_IN_DEV) {
    return false;
  }

  return true;
}

function getRetentionStorageKey(visitorId: string) {
  return `${CHAT_RETENTION_STORAGE_PREFIX}${visitorId}`;
}

function readRetentionRecord(visitorId: string): ChatVisitorRetentionRecord | null {
  try {
    const raw = localStorage.getItem(getRetentionStorageKey(visitorId));
    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw) as Partial<ChatVisitorRetentionRecord>;
    if (
      typeof parsed.firstSeenAt !== 'string' ||
      typeof parsed.lastSeenAt !== 'string' ||
      typeof parsed.visitCount !== 'number'
    ) {
      return null;
    }

    return {
      firstSeenAt: parsed.firstSeenAt,
      lastSeenAt: parsed.lastSeenAt,
      visitCount: parsed.visitCount,
    };
  } catch {
    return null;
  }
}

function writeRetentionRecord(visitorId: string, record: ChatVisitorRetentionRecord) {
  try {
    localStorage.setItem(getRetentionStorageKey(visitorId), JSON.stringify(record));
  } catch {
    // Ignore storage write failures so chat remains usable.
  }
}

function roundToTwoDecimals(value: number) {
  return Math.round(value * 100) / 100;
}

export function updateChatVisitorRetention(
  visitorId: string
): ChatVisitorRetentionSnapshot {
  const now = new Date();
  const nowIso = now.toISOString();
  const existing = readRetentionRecord(visitorId);

  if (!existing) {
    const firstVisit: ChatVisitorRetentionRecord = {
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      visitCount: 1,
    };
    writeRetentionRecord(visitorId, firstVisit);

    return {
      ...firstVisit,
      previousLastSeenAt: null,
      isReturningVisitor: false,
      hoursSinceLastVisit: null,
      daysSinceLastVisit: null,
    };
  }

  const previousLastSeenAt = existing.lastSeenAt;
  const previousLastSeenMs = new Date(previousLastSeenAt).getTime();
  const diffMs = Number.isFinite(previousLastSeenMs)
    ? Math.max(0, now.getTime() - previousLastSeenMs)
    : 0;
  const updatedRecord: ChatVisitorRetentionRecord = {
    firstSeenAt: existing.firstSeenAt,
    lastSeenAt: nowIso,
    visitCount: existing.visitCount + 1,
  };

  writeRetentionRecord(visitorId, updatedRecord);

  return {
    ...updatedRecord,
    previousLastSeenAt,
    isReturningVisitor: true,
    hoursSinceLastVisit: roundToTwoDecimals(diffMs / (1000 * 60 * 60)),
    daysSinceLastVisit: roundToTwoDecimals(diffMs / (1000 * 60 * 60 * 24)),
  };
}

export function initChatAnalytics(identity: ChatAnalyticsIdentity) {
  if (!canCaptureAnalytics()) {
    return false;
  }

  if (!initialized) {
    posthog.init(POSTHOG_KEY, {
      api_host: POSTHOG_HOST,
      defaults: '2026-01-30',
      capture_pageview: true,
      capture_pageleave: true,
      autocapture: {
        url_allowlist: CHAT_URL_ALLOWLIST,
        dom_event_allowlist: ['click'],
        element_allowlist: ['a', 'button'],
        capture_copied_text: false,
      },
      session_recording: {
        maskAllInputs: true,
        maskTextSelector: '[data-chat-sensitive="true"]',
      },
    });

    initialized = true;
  }

  const retentionProperties = identity.retention
    ? {
        chat_first_seen_at: identity.retention.firstSeenAt,
        chat_last_seen_at: identity.retention.lastSeenAt,
        chat_previous_last_seen_at: identity.retention.previousLastSeenAt,
        chat_visit_count: identity.retention.visitCount,
        chat_is_returning_visitor: identity.retention.isReturningVisitor,
        chat_hours_since_last_visit: identity.retention.hoursSinceLastVisit,
        chat_days_since_last_visit: identity.retention.daysSinceLastVisit,
      }
    : {};

  posthog.identify(identity.distinctId, {
    visitor_id: identity.visitorId,
    auth_state: identity.isAuthenticated ? 'authenticated' : 'anonymous',
    user_role: identity.userRole || 'patient',
    ...retentionProperties,
  });

  posthog.register({
    chat_route: '/chat',
    visitor_id: identity.visitorId,
    auth_state: identity.isAuthenticated ? 'authenticated' : 'anonymous',
    user_role: identity.userRole || 'patient',
    ...retentionProperties,
  });

  return true;
}

export function captureChatEvent(
  eventName: string,
  properties: ChatAnalyticsProperties = {}
) {
  if (!canCaptureAnalytics() || !initialized) {
    return;
  }

  posthog.capture(eventName, properties);
}

export function includeMessageTextInAnalytics() {
  return INCLUDE_MESSAGE_TEXT;
}
