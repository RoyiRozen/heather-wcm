/**
 * Cartesia Text-to-Speech client for ultra-low latency voice
 * Uses Vercel Blob for persistent storage in production
 */

import { createLogger } from '../../common/src/logger';
import { put } from '@vercel/blob';
import { ITTSClient } from './tts-types';
import { getCartesiaTtsBytesUrl } from '../../common/src/region-config';
import { getCartesiaApiKey } from './realtime-voice-config';

const logger = createLogger('cartesia-client');

export class CartesiaClient implements ITTSClient {
    private apiKey: string;
    private voiceId: string;
    private useBlob: boolean;
    private version: string;
    private modelId: string;

    constructor(apiKey: string, voiceId: string = 'e07c00bc-4134-4eae-9ea4-1a55fb45746b') {
        this.apiKey = apiKey;
        this.voiceId = voiceId;
        this.version = process.env.CARTESIA_VERSION || '2025-04-16';
        this.modelId = process.env.CARTESIA_TTS_MODEL_ID || 'sonic-3';

        // Use Vercel Blob in production, or if BLOB_READ_WRITE_TOKEN is available
        this.useBlob = !!process.env.BLOB_READ_WRITE_TOKEN || !!process.env.VERCEL;

        logger.info('✨ Cartesia TTS Client initialized', {
            voiceId,
            voiceName: 'Brooke - Big Sister',
            storage: this.useBlob ? 'Vercel Blob' : 'In-Memory',
            hasApiKey: !!apiKey,
        });
    }

    /**
     * Generate speech audio from text using Cartesia TTS
     * Returns a public URL to the audio
     */
    async textToSpeechUrl(text: string): Promise<string> {
        try {
            const sanitizedText = text.substring(0, 4096);
            const filename = `cartesia-${Date.now()}-${Math.random().toString(36).substring(7)}.wav`;

            logger.info('🎤 Generating Cartesia TTS audio', {
                textLength: sanitizedText.length,
                modelId: this.modelId,
                voiceId: this.voiceId,
                filename,
            });

            const startTime = process.hrtime();
            const response = await fetch(getCartesiaTtsBytesUrl(), {
                method: 'POST',
                headers: {
                    'X-API-Key': this.apiKey,
                    'Cartesia-Version': this.version,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    model_id: this.modelId,
                    transcript: sanitizedText,
                    voice: {
                        mode: 'id',
                        id: this.voiceId,
                    },
                    language: 'en',
                    output_format: {
                        container: 'wav',
                        encoding: 'pcm_f32le',
                        sample_rate: 44100,
                    },
                }),
            });

            const diff = process.hrtime(startTime);
            const latencyMs = (diff[0] * 1000 + diff[1] / 1000000).toFixed(2);

            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`Cartesia API error: ${response.status} ${response.statusText} - ${errorText}`);
            }

            const buffer = Buffer.from(await response.arrayBuffer());
            const totalTimeDiff = process.hrtime(startTime);
            const totalTimeMs = (totalTimeDiff[0] * 1000 + totalTimeDiff[1] / 1000000).toFixed(2);

            logger.info('✅ Cartesia TTS latency metrics', {
                apiResponseTimeMs: latencyMs,
                totalProcessingTimeMs: totalTimeMs,
                audioSize: buffer.length,
                charsPerSecond: ((sanitizedText.length / Number(totalTimeMs)) * 1000).toFixed(2),
            });

            // Upload to Vercel Blob if available
            if (this.useBlob) {
                const uploadStart = process.hrtime();
                logger.info('⬆️  Uploading to Vercel Blob...');

                const blob = await put(filename, buffer, {
                    access: 'public',
                    contentType: 'audio/wav',
                });

                const uploadDiff = process.hrtime(uploadStart);
                const uploadLatencyMs = (uploadDiff[0] * 1000 + uploadDiff[1] / 1000000).toFixed(2);

                logger.info('✅ Uploaded to Vercel Blob', {
                    url: blob.url,
                    uploadLatencyMs
                });
                return blob.url;
            } else {
                logger.warn('⚠️  Using data URI fallback (not recommended for production)');
                const base64 = buffer.toString('base64');
                return `data:audio/wav;base64,${base64}`;
            }

        } catch (error) {
            logger.error('❌ Error generating Cartesia TTS audio', error);
            throw error;
        }
    }

    getVoiceId(): string {
        return this.voiceId;
    }
}

/**
 * Create Cartesia client from environment variables
 */
export function createCartesiaClient(): ITTSClient {
    const apiKey = getCartesiaApiKey();
    if (!apiKey) {
        throw new Error('Missing CARTESIA_API_KEY, CARTIA_API_KEY, or CARTSIA_API_KEY environment variable');
    }
    const voiceId =
        process.env.CARTESIA_VOICE_ID?.trim() ||
        'e07c00bc-4134-4eae-9ea4-1a55fb45746b';
    return new CartesiaClient(apiKey, voiceId);
}
