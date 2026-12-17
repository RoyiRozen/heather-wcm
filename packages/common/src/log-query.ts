export type ParsedLogEntry = {
  raw: string;
  timestamp?: string;
  level?: string;
  context?: string;
  message: string;
  data?: Record<string, unknown>;
};

export type LogQueryOptions = {
  sessionId?: string;
  callSid?: string;
  callflowEvent?: string;
  context?: string;
  level?: string;
  contains?: string;
  since?: string;
  until?: string;
  limit?: number;
};

const LOG_LINE_RE =
  /^\[(?<timestamp>[^\]]+)\] \[(?<level>[^\]]+)\] \[(?<context>[^\]]+)\] (?<body>.*)$/;

function tryParseTrailingJson(body: string): {
  message: string;
  data?: Record<string, unknown>;
} {
  const jsonStart = body.lastIndexOf(' {');
  if (jsonStart === -1) {
    return { message: body };
  }

  const message = body.slice(0, jsonStart).trimEnd();
  const jsonText = body.slice(jsonStart + 1);
  try {
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { message, data: parsed as Record<string, unknown> }
      : { message: body };
  } catch {
    return { message: body };
  }
}

export function parseLogLine(line: string): ParsedLogEntry | undefined {
  const match = LOG_LINE_RE.exec(line);
  if (!match?.groups) {
    return undefined;
  }

  const { message, data } = tryParseTrailingJson(match.groups.body);
  return {
    raw: line,
    timestamp: match.groups.timestamp,
    level: match.groups.level,
    context: match.groups.context,
    message,
    data,
  };
}

function toTime(value?: string): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function includesCaseInsensitive(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

export function filterParsedLogs(
  entries: ParsedLogEntry[],
  options: LogQueryOptions = {}
): ParsedLogEntry[] {
  const sinceMs = toTime(options.since);
  const untilMs = toTime(options.until);

  const filtered = entries.filter((entry) => {
    const entryMs = toTime(entry.timestamp);
    if (sinceMs !== undefined && (entryMs === undefined || entryMs < sinceMs)) {
      return false;
    }
    if (untilMs !== undefined && (entryMs === undefined || entryMs > untilMs)) {
      return false;
    }
    if (options.level && entry.level?.toLowerCase() !== options.level.toLowerCase()) {
      return false;
    }
    if (options.context && entry.context?.toLowerCase() !== options.context.toLowerCase()) {
      return false;
    }
    if (options.sessionId && entry.data?.sessionId !== options.sessionId) {
      return false;
    }
    if (options.callSid && entry.data?.callSid !== options.callSid) {
      return false;
    }
    if (options.callflowEvent && entry.data?.callflowEvent !== options.callflowEvent) {
      return false;
    }
    if (options.contains) {
      const payloadText = entry.data ? JSON.stringify(entry.data) : '';
      if (
        !includesCaseInsensitive(entry.raw, options.contains) &&
        !includesCaseInsensitive(entry.message, options.contains) &&
        !includesCaseInsensitive(payloadText, options.contains)
      ) {
        return false;
      }
    }
    return true;
  });

  if (options.limit && options.limit > 0) {
    return filtered.slice(-options.limit);
  }

  return filtered;
}

export function queryParsedLogs(lines: string[], options: LogQueryOptions = {}): ParsedLogEntry[] {
  const parsed = lines
    .map((line) => parseLogLine(line))
    .filter((entry): entry is ParsedLogEntry => Boolean(entry));
  return filterParsedLogs(parsed, options);
}
