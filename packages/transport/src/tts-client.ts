/**
 * OpenAI Text-to-Speech client for natural-sounding voice
 * Uses Vercel Blob for persistent storage in production
 */

import OpenAI from 'openai';
import { createLogger } from '../../common/src/logger';
import { getOpenAiSdkOptions } from '../../common/src/region-config';
import { put } from '@vercel/blob';
import { ITTSClient } from './tts-types';
import { getCartesiaApiKey } from './realtime-voice-config';

const logger = createLogger('tts-client');

export type OpenAIVoice = 'alloy' | 'echo' | 'fable' | 'onyx' | 'nova' | 'shimmer';

export class OpenAITTSClient implements ITTSClient {
  private openai: OpenAI;
  private voice: OpenAIVoice;
  private useBlob: boolean;

  constructor(apiKey: string, voice: OpenAIVoice = 'nova') {
    this.openai = new OpenAI(getOpenAiSdkOptions(apiKey));
    this.voice = voice;

    // Use Vercel Blob in production, or if BLOB_READ_WRITE_TOKEN is available
    this.useBlob = !!process.env.BLOB_READ_WRITE_TOKEN || !!process.env.VERCEL;

    logger.info('✨ OpenAI TTS Client initialized', {
      voice,
      storage: this.useBlob ? 'Vercel Blob' : 'In-Memory',
      environment: process.env.VERCEL ? 'Vercel' : 'Local',
      hasApiKey: !!apiKey,
    });
  }

  /**
   * Generate speech audio from text using OpenAI TTS
   * Returns a public URL to the audio
   */
  async textToSpeechUrl(text: string): Promise<string> {
    try {
      const sanitizedText = text.substring(0, 4096); // OpenAI TTS has 4096 char limit

      const filename = `tts-${Date.now()}-${Math.random().toString(36).substring(7)}.mp3`;

      logger.info('🎤 Generating OpenAI TTS audio', {
        textLength: sanitizedText.length,
        textPreview: sanitizedText.substring(0, 100) + '...',
        voice: this.voice,
        filename,
        willUseBlob: this.useBlob,
      });

      // Call OpenAI TTS API
      const startTime = Date.now();
      const mp3Response = await this.openai.audio.speech.create({
        model: 'tts-1', // Use 'tts-1-hd' for higher quality (slower, more expensive)
        voice: this.voice,
        input: sanitizedText,
        response_format: 'mp3',
        speed: 1.0, // Slightly faster for lower latency (1.0-4.0 supported, 1.15 is natural)
      });

      const buffer = Buffer.from(await mp3Response.arrayBuffer());
      const generationTime = Date.now() - startTime;

      logger.info('✅ OpenAI TTS generation complete', {
        audioSize: buffer.length,
        generationTimeMs: generationTime,
      });

      // Upload to Vercel Blob if available
      if (this.useBlob) {
        logger.info('⬆️  Uploading to Vercel Blob...');

        const blob = await put(filename, buffer, {
          access: 'public',
          contentType: 'audio/mpeg',
        });

        logger.info('✅ Uploaded to Vercel Blob', {
          url: blob.url,
          size: buffer.length,
        });

        return blob.url;
      } else {
        // Fallback: Return as data URI for local testing
        // NOTE: This has size limits and won't work well in production
        logger.warn('⚠️  Using data URI fallback (not recommended for production)');
        const base64 = buffer.toString('base64');
        return `data:audio/mpeg;base64,${base64}`;
      }

    } catch (error) {
      logger.error('❌ Error generating TTS audio', error);
      throw error;
    }
  }

  /**
   * Get current voice setting
   */
  getVoice(): OpenAIVoice {
    return this.voice;
  }
}

import { createCartesiaClient } from './cartesia-client';

/**
 * Create TTS client from environment variables.
 * Prioritizes Cartesia if CARTESIA_API_KEY/CARTIA_API_KEY is present,
 * otherwise falls back to OpenAI.
 */
export function createTTSClient(): ITTSClient {
  // Try Cartesia first if key is available
  if (getCartesiaApiKey()) {
    try {
      return createCartesiaClient();
    } catch (error) {
      logger.error('Failed to initialize Cartesia client, falling back to OpenAI', error);
    }
  }

  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    throw new Error('Missing OPENAI_API_KEY, CARTESIA_API_KEY, CARTIA_API_KEY, or CARTSIA_API_KEY environment variable');
  }

  // Use 'nova' for warm, natural female voice
  // Other options: 'alloy' (neutral), 'shimmer' (soft female), 'fable' (expressive)
  return new OpenAITTSClient(apiKey, 'nova');
}
