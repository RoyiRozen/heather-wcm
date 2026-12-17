/**
 * Twilio dial options for office calls. Off = undefined, so makeCall's
 * arguments are exactly today's. Shadow/on wait for the end of a voicemail
 * greeting (machine_end_beep), cap ringing, and use the office-call time limit.
 */
import type { OfficeCallDialOptions } from '../../../../../packages/transport/src/voice-client';
import { officeCallLimits, officePhoneNavMode } from '../../../../../packages/triage/src/office-line/settings';

export function officeCallDialOptions(env: NodeJS.ProcessEnv = process.env): OfficeCallDialOptions | undefined {
  if (officePhoneNavMode(env) === 'off') return undefined;
  const limits = officeCallLimits(env);
  return {
    machineDetection: 'DetectMessageEnd',
    ringTimeoutSeconds: limits.ringSeconds,
    timeLimitSeconds: Math.round(limits.callMs / 1000),
  };
}
