/**
 * Twilio Voice client for programmable voice calls
 * Supports both traditional TTS and OpenAI-powered natural voice
 */

import twilio from 'twilio';
import { isTelephonyOff, TelephonyOffError } from '../../common/src/telephony-mode';
import { telephonyOffTwilioClient } from './telephony-off-client';
import { CallResult } from '../../common/src/types';
import { createLogger } from '../../common/src/logger';
import { getVoiceMaxCallSeconds } from '../../common/src/call-length-cap';
import {
  amdSkippedLogData,
  shouldSkipAmd,
  type AmdSkipPatient,
} from '../../common/src/amd-skip';
import { ITTSClient } from './tts-types';

const logger = createLogger('voice-client');

/**
 * Dial options for calls Heather makes to OFFICES with OFFICE_PHONE_NAV_MODE
 * shadow/on. Patient calls never pass these, so their Twilio arguments are
 * unchanged (pinned in __tests__/voice-client-office-options.test.ts).
 */
export interface OfficeCallDialOptions {
  machineDetection?: 'Enable' | 'DetectMessageEnd';
  ringTimeoutSeconds?: number;
  timeLimitSeconds?: number;
}

export class VoiceClient {
  private client: twilio.Twilio;
  private defaultFrom: string;
  private ttsClient?: ITTSClient;
  private baseUrl?: string;

  constructor(accountSid: string, authToken: string, defaultFrom: string, ttsClient?: ITTSClient, baseUrl?: string) {
    // Phone off (TELEPHONY=off, wcm-pilot): never connect to Twilio. Every dial,
    // recording or call change throws TelephonyOffError; TwiML builders still work.
    this.client = isTelephonyOff() ? telephonyOffTwilioClient() : twilio(accountSid, authToken);
    this.defaultFrom = defaultFrom;
    this.ttsClient = ttsClient;
    this.baseUrl = baseUrl;
    logger.info('Voice Client initialized', {
      from: defaultFrom,
      hasTTS: !!ttsClient,
      baseUrl
    });
  }

  /**
   * Make an outbound voice call
   */
  async makeCall(
    to: string,
    twimlUrl: string,
    statusCallbackUrl?: string,
    recordingStatusCallback?: string,
    officeCall?: OfficeCallDialOptions,
    /**
     * Patient behind this dial, when the caller has one. Used only to decide
     * the AMD skip. Office and other third-party dials omit it; a number on
     * `AMD_SKIP_NUMBERS` still skips from `to` alone. Empty env: ignored.
     */
    amdPatient?: AmdSkipPatient | null,
  ): Promise<CallResult> {
    if (isTelephonyOff()) {
      logger.info('Call not placed: calls and texts are off for this site', { reason: 'telephony_off' });
      throw new TelephonyOffError();
    }
    // Normalize 'to' number (remove spaces, hyphens, dots, parentheses)
    const normalizedTo = to.replace(/[\s\-\.\(\)]/g, '');

    logger.info('Making voice call', { to: normalizedTo, originalTo: to, twimlUrl, statusCallbackUrl, baseUrl: this.baseUrl });

    try {
      const callArgs: any = {
        to: normalizedTo,
        from: this.defaultFrom,
        url: twimlUrl,
        // Hard cap on call length (LLM cost plan 1.7; 40 min default). The
        // realtime session says a goodbye a minute earlier; this is the backstop.
        timeLimit: officeCall?.timeLimitSeconds ?? getVoiceMaxCallSeconds(),
        // Office calls only: how long to let it ring before "no answer".
        ...(officeCall?.ringTimeoutSeconds ? { timeout: officeCall.ringTimeoutSeconds } : {}),
      };

      if (statusCallbackUrl) {
        callArgs.statusCallback = statusCallbackUrl;
        callArgs.statusCallbackEvent = ['initiated', 'ringing', 'answered', 'completed'];
        callArgs.statusCallbackMethod = 'POST';
      }

      // Record the call FROM ANSWER, configured at creation time. This avoids the
      // race where a separate recordings.create() runs while the call is still
      // queued/ringing (Twilio 21220 "Call is not in-progress") and gets marked
      // failed. Twilio starts recording itself once the callee answers, then
      // fires the recording-status callback when the mp3 is ready.
      if (recordingStatusCallback) {
        callArgs.record = true;
        callArgs.recordingChannels = 'mono';
        callArgs.recordingStatusCallback = recordingStatusCallback;
        callArgs.recordingStatusCallbackEvent = ['completed', 'absent'];
        callArgs.recordingStatusCallbackMethod = 'POST';
      }

      // Enable async machine detection so TwiML is fetched immediately
      // Without asyncAmd, Twilio waits ~5s for AMD before calling the TwiML URL,
      // causing the callee to hear 5+ seconds of silence after picking up.
      // Office calls with phone navigation wait for the END of a voicemail
      // greeting (machine_end_beep), so a message lands after the beep. The
      // verdict is a signal for the line tracker only; it never changes the call.
      //
      // Test lines (AMD_SKIP_NUMBERS, or a marked test patient with
      // AMD_SKIP_TEST_PATIENTS on) omit AMD entirely. The regular statusCallback
      // above is unchanged. Default env leaves these four fields exactly as before.
      const amdSkip = shouldSkipAmd({ toNumber: normalizedTo, patient: amdPatient ?? null });
      const skippedLog = amdSkippedLogData(amdSkip, normalizedTo);
      if (skippedLog) {
        logger.info('Answering-machine detection skipped', skippedLog);
      } else {
        callArgs.machineDetection = officeCall?.machineDetection ?? 'Enable';
        callArgs.asyncAmd = true;
        callArgs.asyncAmdStatusCallback = statusCallbackUrl;
        callArgs.asyncAmdStatusCallbackMethod = 'POST';
      }

      const call = await this.client.calls.create(callArgs);

      const result: CallResult = {
        sid: call.sid,
        status: call.status,
        to: call.to,
        from: call.from,
        dateCreated: call.dateCreated,
      };

      logger.info('Voice call initiated', { sid: call.sid, status: call.status });
      return result;
    } catch (error) {
      logger.error('Error making voice call', error, { to });
      throw error;
    }
  }

  /**
   * Ring a staff phone (nurse line, FEATURE_NURSE_LIVE_CALLS). Unlike makeCall:
   * no machine detection (the TwiML screen asks the nurse to press 1, so a
   * nurse's voicemail can never take the patient), no recording, and the phone
   * stops ringing after `ringSeconds`.
   */
  async dialStaffLeg(
    to: string,
    twimlUrl: string,
    statusCallbackUrl: string,
    ringSeconds: number
  ): Promise<CallResult> {
    if (isTelephonyOff()) {
      logger.info('Staff leg not placed: calls and texts are off for this site', { reason: 'telephony_off' });
      throw new TelephonyOffError();
    }
    const normalizedTo = to.replace(/[\s\-\.\(\)]/g, '');
    const call = await this.client.calls.create({
      to: normalizedTo,
      from: this.defaultFrom,
      url: twimlUrl,
      method: 'POST',
      timeout: ringSeconds,
      timeLimit: getVoiceMaxCallSeconds(),
      statusCallback: statusCallbackUrl,
      statusCallbackEvent: ['answered', 'completed'],
      statusCallbackMethod: 'POST',
    });
    logger.info('Staff leg initiated', { sid: call.sid, status: call.status });
    return { sid: call.sid, status: call.status, to: call.to, from: call.from, dateCreated: call.dateCreated };
  }

  /**
   * Generate TwiML for gathering speech input with OpenAI TTS
   * Falls back to Twilio <Say> if TTS client not available
   */
  async generateGatherTwiML(prompt: string, action: string, timeout = 5): Promise<string> {
    // Escape the action URL for XML attribute (& becomes &amp;)
    const escapedAction = action.replace(/&/g, '&amp;');

    logger.info('🎤 generateGatherTwiML called', {
      hasTTSClient: !!this.ttsClient,
      promptLength: prompt.length,
      promptPreview: prompt.substring(0, 80) + '...',
    });

    // Try to use OpenAI TTS if available
    if (this.ttsClient) {
      try {
        logger.info('🚀 Attempting OpenAI TTS generation...');
        const audioUrl = await this.ttsClient.textToSpeechUrl(prompt);

        // Twilio doesn't support data URIs in <Play> tags - need a public URL
        // If we get a data URI, fall back to <Say> instead
        if (audioUrl.startsWith('data:')) {
          logger.warn('⚠️ Got data URI from TTS, Twilio cannot play data URIs. Falling back to <Say>');
          // Fall through to Twilio Say
        } else {
          logger.info('✅ Using OpenAI TTS for prompt', {
            audioUrl: audioUrl.substring(0, 100) + '...',
            urlType: 'public-url',
          });

          return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" timeout="${timeout}" action="${escapedAction}" language="en-US">
    <Play>${this.escapeTwiML(audioUrl)}</Play>
  </Gather>
</Response>`;
        }
      } catch (error) {
        logger.error('❌ OpenAI TTS failed, falling back to Polly', error);
        // Fall through to Twilio Say
      }
    } else {
      logger.warn('⚠️ No TTS client available, using Polly fallback');
    }

    // Fallback to Twilio's built-in TTS
    logger.info('🔊 Using Polly.Joanna fallback voice');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" timeout="${timeout}" action="${escapedAction}" language="en-US">
    <Say voice="Polly.Joanna">${this.escapeTwiML(prompt)}</Say>
  </Gather>
</Response>`;
  }

  /**
   * Generate TwiML for speaking text with OpenAI TTS
   * Falls back to Twilio <Say> if TTS client not available
   */
  async generateSayTwiML(text: string): Promise<string> {
    logger.info('🎤 generateSayTwiML called', {
      hasTTSClient: !!this.ttsClient,
      textLength: text.length,
      textPreview: text.substring(0, 80) + '...',
    });

    // Try to use OpenAI TTS if available
    if (this.ttsClient) {
      try {
        logger.info('🚀 Attempting OpenAI TTS generation...');
        const audioUrl = await this.ttsClient.textToSpeechUrl(text);

        // Twilio doesn't support data URIs in <Play> tags - need a public URL
        // If we get a data URI, fall back to <Say> instead
        if (audioUrl.startsWith('data:')) {
          logger.warn('⚠️ Got data URI from TTS, Twilio cannot play data URIs. Falling back to <Say>');
          // Fall through to Twilio Say
        } else {
          logger.info('✅ Using OpenAI TTS for response', {
            audioUrl: audioUrl.substring(0, 100) + '...',
            urlType: 'public-url',
          });

          return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Play>${this.escapeTwiML(audioUrl)}</Play>
</Response>`;
        }
      } catch (error) {
        logger.error('❌ OpenAI TTS failed, falling back to Polly', error);
        // Fall through to Twilio Say
      }
    } else {
      logger.warn('⚠️ No TTS client available, using Polly fallback');
    }

    // Fallback to Twilio's built-in TTS (using Polly.Joanna for better female voice)
    logger.info('🔊 Using Polly.Joanna fallback voice');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${this.escapeTwiML(text)}</Say>
</Response>`;
  }

  /**
   * Legacy sync method for backward compatibility
   * @deprecated Use async generateGatherTwiML instead
   */
  generateGatherTwiMLSync(prompt: string, action: string, timeout = 5): string {
    const escapedAction = action.replace(/&/g, '&amp;');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" timeout="${timeout}" action="${escapedAction}" language="en-US">
    <Say voice="Polly.Joanna">${this.escapeTwiML(prompt)}</Say>
  </Gather>
</Response>`;
  }

  /**
   * Legacy sync method for backward compatibility
   * @deprecated Use async generateSayTwiML instead
   */
  generateSayTwiMLSync(text: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${this.escapeTwiML(text)}</Say>
</Response>`;
  }

  /**
   * Start a Twilio call recording for an active call.
   *
   * Produces a single mixed mono mp3 (caller + assistant on one track).
   * Twilio invokes `recordingStatusCallback` once the recording is `completed`
   * (or `absent` if no audio was captured); the webhook then downloads the
   * mp3 and uploads it to Vercel Blob.
   *
   * Safe to call after the call is connected; errors are surfaced to the
   * caller so they can decide whether to swallow them.
   */
  async startCallRecording(
    callSid: string,
    recordingStatusCallback: string
  ): Promise<{ sid: string; status: string } | null> {
    logger.info('Starting call recording', { callSid, recordingStatusCallback });

    // Inbound calls arm recording via this REST call AFTER answer (unlike
    // outbound, which records from answer at call creation). recordings.create
    // races the call becoming in-progress and throws Twilio 21220 ("Call is not
    // in-progress") when it lands during the queued/ringing window. Retry a few
    // times with backoff so a transient not-yet-in-progress state recovers; if
    // the call has genuinely ended (short hangup) the retries exhaust and we
    // surface the error to the caller, which marks the row failed.
    const maxAttempts = 4;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const recording = await this.client.calls(callSid).recordings.create({
          recordingChannels: 'mono',
          recordingStatusCallback,
          recordingStatusCallbackEvent: ['completed', 'absent'],
          recordingStatusCallbackMethod: 'POST',
        });

        logger.info('✅ Call recording started', {
          callSid,
          recordingSid: recording.sid,
          status: recording.status,
          attempt,
        });

        return { sid: recording.sid, status: recording.status };
      } catch (error) {
        lastError = error;
        const code = (error as { code?: number })?.code;
        if (code === 21220 && attempt < maxAttempts) {
          const backoffMs = 400 * attempt;
          logger.warn('Call not yet in-progress for recording; retrying', {
            callSid,
            attempt,
            backoffMs,
          });
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        logger.error('Failed to start call recording', error, { callSid, attempt });
        throw error;
      }
    }
    throw lastError;
  }

  /**
   * Update an active call with new TwiML
   */
  async updateCall(callSid: string, twiml: string): Promise<void> {
    logger.info('Updating active call', { callSid, twimlLength: twiml.length });

    try {
      await this.client.calls(callSid).update({
        twiml: twiml,
      });
      logger.info('Call updated successfully', { callSid });
    } catch (error) {
      logger.error('Error updating call', error, { callSid });
      throw error;
    }
  }

  /**
   * Who is on the other end of a call: Twilio's own record of the leg, so a
   * caller of this never trusts a stored phone (a tester patient's row holds a
   * placeholder; the real line is only the dial target). Read-only.
   */
  async getCallLine(callSid: string): Promise<{ direction: string | null; to: string | null; from: string | null }> {
    const call = await this.client.calls(callSid).fetch();
    return { direction: call.direction ?? null, to: call.to ?? null, from: call.from ?? null };
  }

  /**
   * Hang up a call that is ringing or in progress.
   *
   * Twilio uses one verb for both: setting status to 'completed' cancels a leg
   * that has not been answered yet and hangs up one that has. A leg that already
   * reached a terminal state returns 20009; that is treated as success, since the
   * caller only wants the call to be over.
   */
  async endCall(callSid: string): Promise<void> {
    logger.info('Ending call', { callSid });

    try {
      await this.client.calls(callSid).update({ status: 'completed' });
      logger.info('Call ended successfully', { callSid });
    } catch (error) {
      const code = (error as { code?: number })?.code;
      if (code === 20009) {
        logger.info('Call was already terminal, nothing to end', { callSid });
        return;
      }
      logger.error('Error ending call', error, { callSid });
      throw error;
    }
  }

  /**
   * Escape special characters for TwiML
   */
  private escapeTwiML(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }
}

/**
 * Create a Voice client from environment variables
 * Optionally includes OpenAI or Cartesia TTS for natural-sounding voice
 */
export function createVoiceClient(ttsClient?: ITTSClient, baseUrl?: string): VoiceClient {
  // Phone off: no Twilio settings needed; every dial throws TelephonyOffError.
  if (isTelephonyOff()) {
    return new VoiceClient('', '', process.env.TWILIO_PHONE_FROM ?? '', ttsClient, baseUrl || process.env.BASE_URL);
  }

  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_PHONE_FROM;

  if (!accountSid || !authToken || !from) {
    throw new Error('Missing required Twilio environment variables');
  }

  const clientBaseUrl = baseUrl || process.env.BASE_URL;
  return new VoiceClient(accountSid, authToken, from, ttsClient, clientBaseUrl);
}

