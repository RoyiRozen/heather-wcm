/**
 * Live call supervision: synthetic calls' fake telephony, keyed by their
 * synthetic call SID. A synthetic SID is never sent to Twilio. Dependency-free
 * on purpose (the simulation imports it without loading the database layer).
 */
import type { TelephonyPort } from './telephony';

export const SYNTHETIC_SID_PREFIX = 'SYN-';

const syntheticTelephony = new Map<string, TelephonyPort>();

export function syntheticTelephonyFor(callSid: string): TelephonyPort | null {
  return syntheticTelephony.get(callSid) ?? null;
}

/** Synthetic runner: route this call's hang-up to its fake adapter. Returns the unregister function. */
export function registerSyntheticTelephony(callSid: string, port: TelephonyPort): () => void {
  if (!callSid.startsWith(SYNTHETIC_SID_PREFIX)) throw new Error('synthetic telephony needs a synthetic call SID');
  syntheticTelephony.set(callSid, port);
  return () => {
    if (syntheticTelephony.get(callSid) === port) syntheticTelephony.delete(callSid);
  };
}
