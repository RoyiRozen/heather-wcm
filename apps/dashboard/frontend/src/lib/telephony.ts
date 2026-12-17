/**
 * Is the phone on for this site? (WCM AWS package D.)
 *
 * With TELEPHONY=off on the server (wcm-pilot), every control that would call
 * or text a patient is greyed out with one plain sentence. The server refuses
 * those requests anyway (409 telephony_off); this only makes the screen honest.
 * Asked once per page load. If the question itself fails, the controls stay
 * enabled and the server's refusal is what the user sees.
 */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { PHONE_ON, telephonyStateFrom, type TelephonyState } from './telephony-state';

export { TELEPHONY_OFF_FALLBACK_MESSAGE, telephonyStateFrom } from './telephony-state';
export type { TelephonyState } from './telephony-state';

let pending: Promise<TelephonyState> | null = null;

export function loadTelephonyState(): Promise<TelephonyState> {
  if (!pending) {
    pending = api
      .request<unknown>('/api/runtime-capabilities')
      .then(telephonyStateFrom)
      .catch(() => {
        pending = null; // ask again next time
        return PHONE_ON;
      });
  }
  return pending;
}

export function useTelephony(): TelephonyState {
  const [state, setState] = useState<TelephonyState>(PHONE_ON);
  useEffect(() => {
    let alive = true;
    void loadTelephonyState().then((next) => {
      if (alive) setState(next);
    });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}
