/**
 * FEATURE_VOICE_STREAM_RESUME (OFF by default): a broken Twilio media stream
 * no longer ends the call.
 *
 * Oct 14, 2026 (CA1f18dbcf…, in-ED teach-back): the WebSocket between Twilio
 * and our edge broke mid-call (Twilio alert 31903, "Connection Broken Pipe";
 * no `stop` frame; we saw a 1006 eighteen seconds later). Our TwiML was a bare
 * `<Connect><Stream>`, and Twilio runs the remaining TwiML when a stream ends,
 * so with nothing left it hung up on the patient.
 *
 * With the flag on, `<Connect action="/api/voice/stream-ended">` makes Twilio
 * ask us what to do when the stream ends. This module holds the one decision:
 * resume the same live session on a fresh stream, or hang up because we ended
 * it on purpose. The registry is per process, which is enough with one Railway
 * replica; a request that lands on a process without the session hangs up,
 * exactly as before the flag. Plan: docs/voice-reliability/CALL_DROP_PLAN_2026-10-14.md.
 */

/** At most this many resumes per call; a line that keeps breaking ends. */
export const STREAM_RESUME_MAX_ATTEMPTS = 2;

const DEFAULT_GRACE_MS = 20_000;
const MIN_GRACE_MS = 3_000;
const MAX_GRACE_MS = 60_000;
const DEFAULT_MEDIA_GAP_MS = 4_000;
const MIN_MEDIA_GAP_MS = 1_500;

export function isVoiceStreamResumeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.FEATURE_VOICE_STREAM_RESUME ?? '').trim().toLowerCase() === 'true';
}

/** How long a broken session waits for Twilio to reconnect before it ends. */
export function streamResumeGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = parseInt(env.VOICE_STREAM_RESUME_GRACE_MS ?? '', 10);
  if (!Number.isFinite(value)) return DEFAULT_GRACE_MS;
  return Math.min(MAX_GRACE_MS, Math.max(MIN_GRACE_MS, value));
}

/**
 * Twilio sends an inbound media frame every 20 ms for the whole call, silence
 * included, so this long without one means the stream is dead even if the
 * socket still looks open (our edge kept a dead leg open for 18 s on Oct 14).
 */
export function twilioMediaGapMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = parseInt(env.VOICE_TWILIO_MEDIA_GAP_MS ?? '', 10);
  if (!Number.isFinite(value)) return DEFAULT_MEDIA_GAP_MS;
  return Math.max(MIN_MEDIA_GAP_MS, value);
}

export interface StreamResumeEntry {
  /** We closed the stream deliberately (goodbye, provider failure, transfer). */
  serverEnded?: { code: number; reason: string; at: number };
  /** The socket broke and the session is held for a resume. */
  brokenAt?: number;
  resumeCount: number;
}

const registry = new Map<string, StreamResumeEntry>();

/**
 * Written only by the realtime voice server; read by the stream-ended route.
 * Every method is a no-op for a session that was never registered, so a stray
 * call can never resurrect a finished session.
 */
export const voiceStreamRegistry = {
  register(sessionId: string): void {
    registry.set(sessionId, { resumeCount: 0 });
  },
  get(sessionId: string): StreamResumeEntry | undefined {
    return registry.get(sessionId);
  },
  markServerEnded(sessionId: string, code: number, reason: string): void {
    const entry = registry.get(sessionId);
    if (entry && !entry.serverEnded) entry.serverEnded = { code, reason, at: Date.now() };
  },
  markBroken(sessionId: string): void {
    const entry = registry.get(sessionId);
    if (entry) entry.brokenAt ??= Date.now();
  },
  markResumed(sessionId: string): void {
    const entry = registry.get(sessionId);
    if (!entry) return;
    entry.resumeCount += 1;
    entry.brokenAt = undefined;
  },
  unregister(sessionId: string): void {
    registry.delete(sessionId);
  },
  /** Tests only. */
  clear(): void {
    registry.clear();
  },
};

export type StreamEndedDecision =
  | { action: 'resume'; reason: 'stream_broken' }
  | { action: 'hangup'; reason: string }
  /** A transfer replaced the call's TwiML; never answer with a hangup. */
  | { action: 'none'; reason: 'rerouted' };

/** Pure: what to tell Twilio when a `<Connect><Stream>` ends. */
export function decideStreamEnded(input: {
  enabled: boolean;
  entry: StreamResumeEntry | undefined;
  /** Twilio's CallStatus on the action request. */
  callStatus?: string;
  /** Resumes already issued for this call, from the action URL. */
  attempt: number;
}): StreamEndedDecision {
  const { enabled, entry, callStatus, attempt } = input;
  if (!enabled) return { action: 'hangup', reason: 'disabled' };
  if (!entry) return { action: 'hangup', reason: 'unknown_session' };
  if (entry.serverEnded) {
    return entry.serverEnded.reason === 'rerouted'
      ? { action: 'none', reason: 'rerouted' }
      : { action: 'hangup', reason: `server_ended:${entry.serverEnded.reason}` };
  }
  if (callStatus && callStatus !== 'in-progress') {
    return { action: 'hangup', reason: `call_${callStatus}` };
  }
  if (attempt >= STREAM_RESUME_MAX_ATTEMPTS || entry.resumeCount >= STREAM_RESUME_MAX_ATTEMPTS) {
    return { action: 'hangup', reason: 'resume_budget_exhausted' };
  }
  return { action: 'resume', reason: 'stream_broken' };
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** `<Connect>` opening tag: with the flag on, Twilio asks us before hanging up. */
export function buildConnectOpenTag(options: {
  enabled: boolean;
  baseUrl: string;
  sessionId: string;
  attempt?: number;
}): string {
  if (!options.enabled) return '<Connect>';
  const action = `${trimBase(options.baseUrl)}/api/voice/stream-ended?sessionId=${encodeURIComponent(
    options.sessionId
  )}&attempt=${options.attempt ?? 0}`;
  return `<Connect action="${escapeAttr(action)}" method="POST">`;
}

/** Extra `<Stream>` attributes: stream-started / stopped / error callbacks. */
export function buildStreamStatusAttributes(options: {
  enabled: boolean;
  baseUrl: string;
  sessionId: string;
}): string {
  if (!options.enabled) return '';
  const url = `${trimBase(options.baseUrl)}/webhooks/twilio/stream-status?sessionId=${encodeURIComponent(
    options.sessionId
  )}`;
  return ` statusCallback="${escapeAttr(url)}" statusCallbackMethod="POST"`;
}

/** TwiML answering the `<Connect action>` request. */
export function buildStreamEndedTwiml(
  decision: StreamEndedDecision,
  options: { baseUrl: string; streamEndpoint: string; sessionId: string; attempt: number }
): string {
  if (decision.action === 'none') {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<Response></Response>';
  }
  if (decision.action === 'hangup') {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Hangup/>\n</Response>';
  }
  const { baseUrl, streamEndpoint, sessionId, attempt } = options;
  const streamUrl = `${streamEndpoint}?sessionId=${encodeURIComponent(sessionId)}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${buildConnectOpenTag({ enabled: true, baseUrl, sessionId, attempt: attempt + 1 })}
    <Stream url="${escapeAttr(streamUrl)}"${buildStreamStatusAttributes({ enabled: true, baseUrl, sessionId })}>
      <Parameter name="sessionId" value="${escapeAttr(sessionId)}" />
      <Parameter name="resume" value="1" />
    </Stream>
  </Connect>
</Response>`;
}

/**
 * What Heather is told when the stream comes back. Her own conversation is
 * intact (the OpenAI session never dropped); only the phone line did, so the
 * patient may have missed the end of her last turn and Twilio's buffered audio
 * is gone. `unheardMs` is what we sent that Twilio never confirmed playing.
 */
export function buildStreamResumeDirective(input: {
  language?: string;
  unheardMs: number;
  lastAssistantText?: string;
}): string {
  const missedTail = approximateUnheardTail(input.lastAssistantText, input.unheardMs);
  if (input.language === 'es') {
    return [
      'La línea telefónica se cortó unos segundos y acaba de volver. Es la misma llamada: no saludes de nuevo ni empieces otra vez.',
      missedTail
        ? `Es probable que el paciente no haya escuchado el final de lo que dijiste, aproximadamente: "${missedTail}".`
        : 'Es posible que el paciente no haya escuchado lo último que dijiste.',
      'Discúlpate en pocas palabras porque se cortó la línea, repite solo el último punto o la última pregunta que pudo haberse perdido, y sigue desde ahí.',
    ].join(' ');
  }
  return [
    'The phone line cut out for a few seconds and has just come back. This is the same call: do not greet them again or start over.',
    missedTail
      ? `The patient probably did not hear the end of what you last said, roughly: "${missedTail}".`
      : 'The patient may not have heard the last thing you said.',
    'Say sorry in a few words that the line cut out, repeat only the last point or question they may have missed, and continue from there.',
  ].join(' ');
}

/** Spoken English runs ~14 characters a second; good enough to pick a tail. */
const CHARS_PER_SPOKEN_SECOND = 14;
const MAX_TAIL_CHARS = 280;

export function approximateUnheardTail(text: string | undefined, unheardMs: number): string | undefined {
  const clean = text?.replace(/\s+/g, ' ').trim();
  if (!clean || unheardMs < 500) return undefined;
  const tailChars = Math.min(MAX_TAIL_CHARS, Math.ceil((unheardMs / 1000) * CHARS_PER_SPOKEN_SECOND));
  if (tailChars >= clean.length) return clean.length > MAX_TAIL_CHARS ? clean.slice(-MAX_TAIL_CHARS) : clean;
  const cut = clean.slice(clean.length - tailChars);
  // Start on a word boundary so the quote is readable.
  const space = cut.indexOf(' ');
  return (space > 0 && space < 20 ? cut.slice(space + 1) : cut).trim();
}
