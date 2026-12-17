/**
 * The Twilio REST client used while the phone is off (TELEPHONY=off in the
 * wcm-pilot runtime, packages/common/src/telephony-mode.ts). It is never
 * connected to Twilio and needs no account settings: touching any part of it
 * (messages, calls, recordings...) throws TelephonyOffError, so no request
 * can reach api.twilio.com.
 */

import type twilio from 'twilio';
import { TelephonyOffError } from '../../common/src/telephony-mode';

export function telephonyOffTwilioClient(): twilio.Twilio {
  const target = {};
  return new Proxy(target, {
    get(_target, property) {
      // Symbols (inspect, toPrimitive) and `then` (an accidental await) are not Twilio use.
      if (typeof property === 'symbol' || property === 'then' || property === 'toJSON') return undefined;
      throw new TelephonyOffError();
    },
    apply() {
      throw new TelephonyOffError();
    },
  }) as unknown as twilio.Twilio;
}
