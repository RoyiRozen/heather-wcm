/**
 * The HTTPS origin Twilio calls back for office calls (TwiML, status, and the
 * stream-ended action). It must be the API host that serves those routes AND
 * runs the media-stream bridges, so it is derived from VOICE_WS_URL.
 *
 * NOT process.env.BASE_URL: in production that is the frontend (Vercel), which
 * 404s the webhook (Twilio 15003) and kills the call before the stream
 * connects. The coordinator rail learned this first; the consumer rail used
 * BASE_URL until Nov 2026. BASE_URL is only the fallback when VOICE_WS_URL is
 * unset (local dev).
 */
export function officeCallWebhookBase(env: NodeJS.ProcessEnv = process.env): string {
  const ws = env.VOICE_WS_URL;
  if (ws) {
    return ws
      .replace('wss://', 'https://')
      .replace('ws://', 'http://')
      .replace(/\/ws\/voice.*$/, '')
      .replace(/\/$/, '');
  }
  return (env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
}
