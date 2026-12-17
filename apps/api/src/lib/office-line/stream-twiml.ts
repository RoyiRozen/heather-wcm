/**
 * TwiML for office calls with OFFICE_PHONE_NAV_MODE=on, and the signed token
 * on the stream-ended action URL. With the setting off, the rails keep their
 * bare <Connect><Stream> byte for byte (routes/coordinator-call.ts,
 * routes/consumer-connections.ts).
 */
import { getJwtSecret } from '../../../../../packages/common/src/auth';
import jwt from 'jsonwebtoken';
import { officeCallWebhookBase } from '../office-call-webhook-base';
import type { StreamEndStep } from './registry';

const PURPOSE = 'office_call_stream';
export type OfficeRail = 'coordinator' | 'clinic';

function secret(): string {
  return getJwtSecret();
}

export function signOfficeStreamToken(rail: OfficeRail, taskId: string): string {
  return jwt.sign({ rail, tid: taskId, purpose: PURPOSE }, secret(), { expiresIn: '6h' });
}

export function verifyOfficeStreamToken(token: string | undefined): { rail: OfficeRail; taskId: string } | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, secret()) as { rail?: string; tid?: string; purpose?: string };
    if (decoded?.purpose !== PURPOSE || !decoded.tid) return null;
    if (decoded.rail !== 'coordinator' && decoded.rail !== 'clinic') return null;
    return { rail: decoded.rail, taskId: decoded.tid };
  } catch {
    return null;
  }
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const RAIL_STREAM: Record<OfficeRail, { path: string; idParam: string }> = {
  coordinator: { path: '/ws/coordinator-call', idParam: 'requestId' },
  clinic: { path: '/ws/clinic-call', idParam: 'actionId' },
};

export function officeCallStreamUrl(rail: OfficeRail, env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.VOICE_WS_URL || (env.BASE_URL || 'ws://localhost:3000').replace(/^http/, 'ws') + '/ws/voice';
  return raw.replace(/\/ws\/voice.*$/, '') + RAIL_STREAM[rail].path;
}

export function officeStreamEndedUrl(rail: OfficeRail, taskId: string): string {
  return `${officeCallWebhookBase()}/api/office-call/stream-ended?t=${encodeURIComponent(signOfficeStreamToken(rail, taskId))}`;
}

/** <Connect action> so a deliberate close asks us what to do next; plus the restream token after a key press. */
export function officeConnectTwiml(input: { rail: OfficeRail; taskId: string; restreamToken?: string | null }): string {
  const { idParam } = RAIL_STREAM[input.rail];
  const restream = input.restreamToken ? `\n      <Parameter name="restream" value="${xml(input.restreamToken)}" />` : '';
  return `<Connect action="${xml(officeStreamEndedUrl(input.rail, input.taskId))}" method="POST">
    <Stream url="${xml(officeCallStreamUrl(input.rail))}">
      <Parameter name="${idParam}" value="${xml(input.taskId)}" />${restream}
    </Stream>
  </Connect>`;
}

export function officeCallTwiml(input: { rail: OfficeRail; taskId: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${officeConnectTwiml(input)}
</Response>`;
}

/**
 * What Twilio does after the bridge closed the media stream on purpose. No
 * step (or anything unexpected) = hang up, which is what a bare <Connect> did.
 */
export function officeStreamEndTwiml(step: StreamEndStep | null, ctx: { rail: OfficeRail; taskId: string }): string {
  if (step?.type === 'press') {
    const keys = step.keys.replace(/[^0-9*#w]/g, '');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Play digits="w${xml(keys)}"/>
  ${officeConnectTwiml({ rail: ctx.rail, taskId: ctx.taskId, restreamToken: step.restreamToken })}
</Response>`;
  }
  if (step?.type === 'voicemail') {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Say voice="Polly.Joanna-Neural"><prosody rate="95%">${xml(step.message)}</prosody></Say><Hangup/></Response>`;
  }
  return '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
}
