/**
 * Twilio SMS client with retry logic and error handling
 * Migrated from send-sms.js with TypeScript and enhanced features
 */

import twilio from 'twilio';
import { SendSMSOptions, SMSResult } from '../../common/src/types';
import { createLogger } from '../../common/src/logger';
import { isTelephonyOff, isTelephonyOffError, TelephonyOffError } from '../../common/src/telephony-mode';
import { telephonyOffTwilioClient } from './telephony-off-client';

const logger = createLogger('sms-client');

export class SMSClient {
  private client: twilio.Twilio;
  private defaultFrom: string;

  constructor(accountSid: string, authToken: string, defaultFrom: string) {
    // Phone off (TELEPHONY=off, wcm-pilot): never connect to Twilio.
    this.client = isTelephonyOff() ? telephonyOffTwilioClient() : twilio(accountSid, authToken);
    this.defaultFrom = defaultFrom;
    logger.info('SMS Client initialized', { from: defaultFrom });
  }

  /**
   * Send an SMS message with retry logic
   */
  async sendSMS(options: SendSMSOptions): Promise<SMSResult> {
    if (isTelephonyOff()) {
      logger.info('SMS not sent: calls and texts are off for this site', { reason: 'telephony_off' });
      throw new TelephonyOffError();
    }
    const { to, body, from, statusCallback } = options;
    const fromNumber = from || this.defaultFrom;

    // Normalize 'to' number (remove spaces, hyphens, dots, parentheses)
    const normalizedTo = to.replace(/[\s\-\.\(\)]/g, '');

    logger.info('Sending SMS', { to: normalizedTo, originalTo: to, from: fromNumber, bodyLength: body.length });

    try {
      const message = await this.client.messages.create({
        body,
        from: fromNumber,
        to: normalizedTo,
        ...(statusCallback ? { statusCallback } : {}),
      });

      const result: SMSResult = {
        sid: message.sid,
        status: message.status,
        to: message.to,
        from: message.from,
        body: message.body,
        dateCreated: message.dateCreated,
      };

      logger.info('SMS sent successfully', { sid: message.sid, status: message.status });
      return result;
    } catch (error) {
      logger.error('Error sending SMS', error, { to, from: fromNumber });
      throw error;
    }
  }

  /**
   * Send SMS with exponential backoff retry (up to 3 attempts)
   */
  async sendSMSWithRetry(options: SendSMSOptions, maxRetries = 3): Promise<SMSResult> {
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await this.sendSMS(options);
      } catch (error) {
        // Phone off is not a failure to retry.
        if (isTelephonyOffError(error)) throw error;
        lastError = error as Error;
        logger.warn(`SMS send attempt ${attempt} failed`, { attempt, maxRetries, error });

        if (attempt < maxRetries) {
          const delayMs = Math.pow(2, attempt) * 1000; // Exponential backoff
          logger.info(`Retrying in ${delayMs}ms...`);
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      }
    }

    logger.error('All SMS send attempts failed', lastError);
    throw lastError || new Error('SMS send failed after all retries');
  }
}

/**
 * Create an SMS client from environment variables
 */
export function createSMSClient(): SMSClient {
  // Phone off: no Twilio settings needed; every send throws TelephonyOffError.
  if (isTelephonyOff()) return new SMSClient('', '', process.env.TWILIO_PHONE_FROM ?? '');

  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_PHONE_FROM;

  if (!accountSid || !authToken || !from) {
    throw new Error('Missing required Twilio environment variables: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_FROM');
  }

  return new SMSClient(accountSid, authToken, from);
}

