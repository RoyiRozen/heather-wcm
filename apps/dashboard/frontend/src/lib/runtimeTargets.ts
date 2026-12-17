const LOCAL_API_BASE = 'http://localhost:3000';
const LOCAL_WS_BASE = 'ws://localhost:3000';
const DEFAULT_REMOTE_API_BASE = 'https://team-63-production.up.railway.app';

/**
 * The WCM build (`vite build --mode wcm`) is served by the same container as
 * the API, so it always talks to the server that served the page and never
 * falls back to MedComm's Railway API (that would send sign-ins and patient
 * data off the WCM site). An explicit VITE_API_BASE_URL / VITE_WS_BASE_URL
 * still wins. Every other build is unchanged.
 */
export const isSameOriginBuild = (): boolean => import.meta.env.MODE === 'wcm';

const pageOrigin = (): string => (typeof window !== 'undefined' ? window.location.origin : '');

const trimEnv = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const unique = (values: Array<string | undefined>): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const value of values) {
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value);
  }

  return result;
};

export const isLocalhostBrowser = (): boolean =>
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

export const getConfiguredApiBaseUrl = (): string | undefined =>
  trimEnv(import.meta.env.VITE_API_BASE_URL as string | undefined);

export const getConfiguredWebSocketBaseUrl = (): string | undefined =>
  trimEnv(import.meta.env.VITE_WS_BASE_URL as string | undefined);

export const getConfiguredFallbackApiBaseUrl = (): string | undefined =>
  trimEnv(import.meta.env.VITE_FALLBACK_API_BASE_URL as string | undefined);

export const getConfiguredFallbackWebSocketBaseUrl = (): string | undefined =>
  trimEnv(import.meta.env.VITE_FALLBACK_WS_BASE_URL as string | undefined);

export const toWebSocketBaseUrl = (value: string): string => {
  if (value.startsWith('ws://') || value.startsWith('wss://')) {
    return value.replace(/\/+$/, '');
  }

  if (value.startsWith('https://')) {
    return value.replace(/^https:\/\//, 'wss://').replace(/\/+$/, '');
  }

  if (value.startsWith('http://')) {
    return value.replace(/^http:\/\//, 'ws://').replace(/\/+$/, '');
  }

  return `wss://${value.replace(/\/+$/, '')}`;
};

export const getPrimaryApiBaseUrl = (): string => {
  const explicitApi = getConfiguredApiBaseUrl();
  if (explicitApi) {
    return explicitApi;
  }

  if (isSameOriginBuild()) {
    return '';
  }

  if (isLocalhostBrowser()) {
    return window.location.port === '5173' ? '' : LOCAL_API_BASE;
  }

  return DEFAULT_REMOTE_API_BASE;
};

export const getApiBaseUrlsForFallback = (): string[] => {
  const primary = getPrimaryApiBaseUrl();
  const explicitFallback = getConfiguredFallbackApiBaseUrl();
  const implicitRemoteFallback =
    !isSameOriginBuild() && !isLocalhostBrowser() ? DEFAULT_REMOTE_API_BASE : undefined;

  return unique([primary, explicitFallback, implicitRemoteFallback]);
};

export const getDashboardWebSocketUrl = (): string => {
  const explicitWs = getConfiguredWebSocketBaseUrl();
  if (explicitWs) {
    return `${toWebSocketBaseUrl(explicitWs)}/ws/dashboard`;
  }

  const explicitApi = getConfiguredApiBaseUrl();
  if (explicitApi) {
    return `${toWebSocketBaseUrl(explicitApi)}/ws/dashboard`;
  }

  if (isSameOriginBuild()) {
    return `${toWebSocketBaseUrl(pageOrigin())}/ws/dashboard`;
  }

  if (isLocalhostBrowser()) {
    return `${LOCAL_WS_BASE}/ws/dashboard`;
  }

  return `${toWebSocketBaseUrl(DEFAULT_REMOTE_API_BASE)}/ws/dashboard`;
};

export const getWebRealtimeTargets = (): {
  apiPrimaryBase: string;
  apiSecondaryBase?: string;
  wsPrimaryBase: string;
  wsSecondaryBase?: string;
} => {
  const explicitApi = getConfiguredApiBaseUrl();
  const explicitWs = getConfiguredWebSocketBaseUrl();
  const fallbackApi = getConfiguredFallbackApiBaseUrl();
  const fallbackWs = getConfiguredFallbackWebSocketBaseUrl();

  if (explicitWs || explicitApi) {
    const apiPrimaryBase =
      explicitApi ||
      explicitWs!.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');
    const wsPrimaryBase = explicitWs
      ? toWebSocketBaseUrl(explicitWs)
      : toWebSocketBaseUrl(apiPrimaryBase);

    return {
      apiPrimaryBase,
      apiSecondaryBase: fallbackApi,
      wsPrimaryBase,
      wsSecondaryBase: fallbackWs ? toWebSocketBaseUrl(fallbackWs) : undefined,
    };
  }

  if (isSameOriginBuild()) {
    const origin = pageOrigin();
    return {
      apiPrimaryBase: origin,
      apiSecondaryBase: fallbackApi,
      wsPrimaryBase: toWebSocketBaseUrl(origin),
      wsSecondaryBase: fallbackWs ? toWebSocketBaseUrl(fallbackWs) : undefined,
    };
  }

  if (isLocalhostBrowser()) {
    return {
      apiPrimaryBase: LOCAL_API_BASE,
      apiSecondaryBase: fallbackApi,
      wsPrimaryBase: LOCAL_WS_BASE,
      wsSecondaryBase: fallbackWs ? toWebSocketBaseUrl(fallbackWs) : undefined,
    };
  }

  const apiPrimaryBase = explicitApi || DEFAULT_REMOTE_API_BASE;
  return {
    apiPrimaryBase,
    apiSecondaryBase: fallbackApi,
    wsPrimaryBase: toWebSocketBaseUrl(apiPrimaryBase),
    wsSecondaryBase: fallbackWs ? toWebSocketBaseUrl(fallbackWs) : undefined,
  };
};
