/**
 * Research connectors (Consumer Heather, Wave 3.3 / 4.1):
 *   - Tavily web search: provider/clinic names only in queries — NEVER the
 *     user's identity or condition (privacy charter). Behind TAVILY_API_KEY.
 *   - Clinic-site crawl: plain fetch + robots.txt check + HTML→text; the LLM
 *     extraction lives in consumer-tools (this module has no model access).
 * Node fetch only; `fetchImpl` injectable for tests.
 */

import type { FetchLike } from './google-client';
import { stripHtml } from './google-client';

export interface TavilyResult {
  title: string;
  url: string;
  content: string;
  score?: number;
}

export interface TavilySearchResponse {
  answer: string | null;
  results: TavilyResult[];
}

export function isTavilyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TAVILY_API_KEY?.trim());
}

/** Words that must never reach a search engine (identity/condition guard — belt and braces). */
const FORBIDDEN_QUERY_PATTERNS = [/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/, /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/, /@/];

/** Build a provider-only query. Strips anything that looks like a phone, DOB, or e-mail. */
export function buildProviderQuery(input: {
  providerName: string;
  clinic?: string | null;
  location?: string | null;
  specialty?: string | null;
  question?: string | null;
}): string {
  const parts = [input.providerName, input.specialty, input.clinic, input.location, input.question]
    .filter((p): p is string => Boolean(p && p.trim()))
    .map((p) => p.trim());
  let q = parts.join(' ');
  for (const pattern of FORBIDDEN_QUERY_PATTERNS) q = q.replace(pattern, ' ');
  return q.replace(/\s{2,}/g, ' ').trim().slice(0, 300);
}

export async function tavilySearch(
  query: string,
  opts?: { maxResults?: number; fetchImpl?: FetchLike; env?: NodeJS.ProcessEnv }
): Promise<TavilySearchResponse> {
  const env = opts?.env ?? process.env;
  const apiKey = env.TAVILY_API_KEY?.trim();
  if (!apiKey) throw new Error('TAVILY_API_KEY is not set');
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const res = await fetchImpl('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      search_depth: 'basic',
      include_answer: true,
      max_results: opts?.maxResults ?? 5,
    }),
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}`);
  const json = (await res.json()) as {
    answer?: string | null;
    results?: Array<{ title?: string; url?: string; content?: string; score?: number }>;
  };
  return {
    answer: json.answer ?? null,
    results: (json.results ?? []).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      content: (r.content ?? '').slice(0, 800),
      score: r.score,
    })),
  };
}

// ---------------------------------------------------------------------------
// Clinic site crawl
// ---------------------------------------------------------------------------

/** Pure: does robots.txt disallow `path` for user-agent *? (simplest reading of the spec). */
export function robotsAllows(robotsTxt: string, path: string, userAgent = 'MedCommHeather'): boolean {
  const lines = robotsTxt.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim());
  let applies = false;
  let disallowed = false;
  let sawSpecific = false;
  // Two passes: specific UA wins over *; within a block, any matching Disallow blocks.
  const evaluate = (targetUa: string): boolean | null => {
    applies = false;
    disallowed = false;
    let seen = false;
    for (const line of lines) {
      const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const value = m[2].trim();
      if (key === 'user-agent') {
        applies = value === targetUa || (targetUa === '*' && value === '*');
        if (applies) seen = true;
      } else if (applies && key === 'disallow') {
        if (value === '') continue;
        if (path.startsWith(value)) disallowed = true;
      } else if (applies && key === 'allow') {
        if (value && path.startsWith(value)) disallowed = false;
      }
    }
    return seen ? !disallowed : null;
  };
  const specific = evaluate(userAgent);
  if (specific !== null) {
    sawSpecific = true;
    return specific;
  }
  const star = evaluate('*');
  return sawSpecific ? true : star ?? true;
}

export interface CrawlResult {
  url: string;
  finalUrl: string;
  title: string | null;
  text: string;
  blockedByRobots: boolean;
  status: number;
}

/**
 * Fetch one page (GET, 8s timeout, ≤ 400 KB), respecting robots.txt. Returns
 * stripped text capped at `maxChars`. Never throws — errors come back as
 * status 0 with empty text so the tool can say "couldn't read that page".
 */
export async function crawlPage(
  rawUrl: string,
  opts?: { maxChars?: number; fetchImpl?: FetchLike; timeoutMs?: number }
): Promise<CrawlResult> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const maxChars = opts?.maxChars ?? 12_000;
  let url: URL;
  try {
    url = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
  } catch {
    return { url: rawUrl, finalUrl: rawUrl, title: null, text: '', blockedByRobots: false, status: 0 };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { url: rawUrl, finalUrl: rawUrl, title: null, text: '', blockedByRobots: false, status: 0 };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 8000);
  try {
    // robots.txt (best effort; a missing/failed robots.txt = allowed)
    try {
      const robotsRes = await fetchImpl(`${url.origin}/robots.txt`, {
        signal: controller.signal,
        headers: { 'User-Agent': 'MedCommHeather/1.0 (+https://medcomm.ai)' },
      });
      if (robotsRes.ok) {
        const robots = await robotsRes.text();
        if (!robotsAllows(robots, url.pathname || '/')) {
          return { url: rawUrl, finalUrl: url.toString(), title: null, text: '', blockedByRobots: true, status: 0 };
        }
      }
    } catch {
      /* ignore */
    }
    const res = await fetchImpl(url.toString(), {
      signal: controller.signal,
      headers: { 'User-Agent': 'MedCommHeather/1.0 (+https://medcomm.ai)', Accept: 'text/html,*/*' },
      redirect: 'follow',
    });
    const contentType = res.headers.get('content-type') ?? '';
    if (!res.ok || !/html|text/i.test(contentType)) {
      return { url: rawUrl, finalUrl: res.url || url.toString(), title: null, text: '', blockedByRobots: false, status: res.status };
    }
    const html = (await res.text()).slice(0, 400_000);
    const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? null;
    return {
      url: rawUrl,
      finalUrl: res.url || url.toString(),
      title,
      text: stripHtml(html).slice(0, maxChars),
      blockedByRobots: false,
      status: res.status,
    };
  } catch {
    return { url: rawUrl, finalUrl: url.toString(), title: null, text: '', blockedByRobots: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}
