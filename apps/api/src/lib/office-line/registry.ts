/**
 * Live office calls on THIS server process (OFFICE_PHONE_NAV_MODE shadow/on).
 *
 * "Decide on close": to press a key, play the voicemail message or hang up,
 * the bridge records the next step here and closes Twilio's media socket
 * itself; Twilio then asks /api/office-call/stream-ended what to do, and the
 * route takes the step from here (one-shot). After a key press the new media
 * stream carries a single-use token, so only the call that asked can reattach.
 *
 * Per process, like the patient stream-resume registry: one WebSocket server
 * instance (or sticky routing) is required, which is true today.
 */
import { randomBytes } from 'crypto';

export type StreamEndStep =
  | { type: 'press'; keys: string; restreamToken: string }
  | { type: 'voicemail'; message: string }
  | { type: 'hangup' };

export interface LiveOfficeCallHandle {
  taskId: string;
  rail: 'coordinator' | 'clinic';
  /** Twilio's answering-machine verdict, delivered from the status route. */
  onAmd?: (answeredBy: string) => void;
  /** A new media stream presenting this call's restream token. */
  adopt?: (ws: unknown, start: { streamSid: string; callSid: string }) => void;
}

interface Entry extends LiveOfficeCallHandle {
  step: StreamEndStep | null;
  restreamToken: string | null;
}

const byCallSid = new Map<string, Entry>();
const finalizing = new Map<string, number>();

export const officeCallRegistry = {
  register(callSid: string, handle: LiveOfficeCallHandle): void {
    byCallSid.set(callSid, { ...handle, step: null, restreamToken: null });
  },
  unregister(callSid: string): void {
    byCallSid.delete(callSid);
  },
  has(callSid: string): boolean {
    return byCallSid.has(callSid);
  },
  count(): number {
    return byCallSid.size;
  },
  deliverAmd(callSid: string, answeredBy: string): boolean {
    const entry = byCallSid.get(callSid);
    if (!entry?.onAmd) return false;
    entry.onAmd(answeredBy);
    return true;
  },
  /** A fresh single-use token for the media stream that follows a key press. */
  issueRestreamToken(callSid: string): string | null {
    const entry = byCallSid.get(callSid);
    if (!entry) return null;
    entry.restreamToken = randomBytes(12).toString('hex');
    return entry.restreamToken;
  },
  planStreamEnd(callSid: string, step: StreamEndStep): void {
    const entry = byCallSid.get(callSid);
    if (entry) entry.step = step;
  },
  /** One-shot: the step for this stream end, or null (= hang up). */
  takeStreamEnd(callSid: string): StreamEndStep | null {
    const entry = byCallSid.get(callSid);
    if (!entry?.step) return null;
    const step = entry.step;
    entry.step = null;
    return step;
  },
  /** One-shot: true when `token` is this call's current restream token and the call adopted the socket. */
  adoptRestream(callSid: string, token: string, ws: unknown, start: { streamSid: string; callSid: string }): boolean {
    const entry = byCallSid.get(callSid);
    if (!entry || !entry.restreamToken || entry.restreamToken !== token || !entry.adopt) return false;
    entry.restreamToken = null;
    entry.adopt(ws, start);
    return true;
  },
  /** The bridge is writing this task's outcome; the Twilio status fallback must not write a second one. */
  markFinalizing(taskId: string, forMs = 60_000, now = Date.now()): void {
    finalizing.set(taskId, now + forMs);
  },
  isFinalizing(taskId: string, now = Date.now()): boolean {
    const until = finalizing.get(taskId);
    if (until === undefined) return false;
    if (until < now) {
      finalizing.delete(taskId);
      return false;
    }
    return true;
  },
  resetForTests(): void {
    byCallSid.clear();
    finalizing.clear();
  },
};
