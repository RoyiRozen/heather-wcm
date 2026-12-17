/**
 * Live call hints client (FEATURE_LIVE_CALL_HINTS).
 *
 * Mirrors `apps/api/src/routes/call-hints.ts` and the view built in
 * `apps/api/src/lib/call-hints/model.ts`. The server resolves org scope; the
 * patient endpoint 404s with the flag off, which the card reads as "hide".
 */
import { apiFetch } from '../api';

export type CallHintKind = 'identity' | 'topic' | 'alert' | 'status';

export interface CallHint {
  key: string;
  kind: CallHintKind;
  text: string;
  at: string;
}

export interface CallGist {
  now: string;
  points: string[];
  updatedAt: string;
}

export interface LiveCallHints {
  patientId: string;
  sessionId: string;
  channel: 'voice' | 'web';
  startedAt: string;
  updatedAt: string;
  live: boolean;
  identityVerified: boolean;
  gist: CallGist | null;
  hints: CallHint[];
}

/** The `call_hints:update` dashboard socket payload: the whole view. */
export type CallHintsUpdateEvent = Partial<LiveCallHints> & { organizationId?: string | null };

export const getPatientCallHints = (patientId: string) =>
  apiFetch<{ hints: LiveCallHints | null }>(`/api/call-hints/patients/${patientId}`);
