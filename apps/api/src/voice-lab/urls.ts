export interface RequestLikeForVoiceLabUrl {
  protocol?: string;
  headers?: Record<string, string | string[] | undefined>;
  get?: (name: string) => string | undefined;
}

const stripTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

export function getVoiceLabBaseUrl(
  req?: RequestLikeForVoiceLabUrl,
  explicitBaseUrl?: string
): string {
  const rawBase = explicitBaseUrl?.trim() || process.env.BASE_URL?.trim();
  if (!rawBase && req) {
    const rawForwardedProto = req.headers?.['x-forwarded-proto'];
    const forwardedProto = Array.isArray(rawForwardedProto)
      ? rawForwardedProto[0]
      : rawForwardedProto;
    const protocol = forwardedProto?.split(',')[0]?.trim() || req.protocol || 'http';
    const host = req.get?.('host');
    if (host) {
      return stripTrailingSlash(`${protocol}://${host}`);
    }
  }

  const normalized = /^https?:\/\//i.test(rawBase || '')
    ? (rawBase as string)
    : `https://${rawBase || 'localhost:3000'}`;
  return stripTrailingSlash(normalized);
}

export function getVoiceLabWebSocketUrl(
  req?: RequestLikeForVoiceLabUrl,
  explicitBaseUrl?: string
): string {
  return `${getVoiceLabBaseUrl(req, explicitBaseUrl)
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')}/ws/voice-lab`;
}

export function isPublicBaseUrl(baseUrl: string): boolean {
  return !/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(baseUrl);
}
