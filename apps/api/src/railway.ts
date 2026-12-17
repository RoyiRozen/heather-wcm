/**
 * Railway Deployment Entry Point
 * Starts the server with WebSocket support for OpenAI Realtime API
 * 
 * This file is used specifically for Railway deployment where:
 * - WebSocket connections are supported (unlike Vercel)
 * - Persistent connections are maintained
 * - Ultra-low latency voice calls (<1 second) are enabled
 * 
 * Note: Migrations run as a Railway preDeployCommand (`npm run db:migrate`)
 * BEFORE the service starts, not during the Docker build (build containers
 * cannot reach the database).
 */

import 'dotenv/config';
import {
  applyRegionalEnvironmentDefaults,
  getRegionalConfigSummary,
} from '../../../packages/common/src/region-config';
import { createLogger } from '../../../packages/common/src/logger';

applyRegionalEnvironmentDefaults();

const logger = createLogger('railway-server');

// Last-resort safety net: keep the process alive on unhandled rejections /
// uncaught exceptions instead of letting Node kill the server mid-call. A
// single bad promise in any code path would otherwise drop every in-flight
// Twilio voice stream (WebSocket) and return 502 for status callbacks, which
// manifests as calls that hang up ~2s after connect. We log loudly so these
// still get noticed and fixed, but we do NOT exit.
process.on('unhandledRejection', (reason) => {
  logger.error('🚨 Unhandled promise rejection (suppressed to keep server alive)', reason as Error, {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

process.on('uncaughtException', (error) => {
  logger.error('🚨 Uncaught exception (suppressed to keep server alive)', error, {
    message: error.message,
    stack: error.stack,
  });
});

// Import the server immediately (which auto-starts on import)
// The server.ts file already initializes everything we need:
// - Express app with all routes
// - HTTP server
// - WebSocket server (if ENABLE_VOICE_STREAMING=true)
// - Graceful shutdown handlers
//
// Migrations are run by Railway's preDeployCommand (`npm run db:migrate`)
// before this process starts.
import './server';

logger.info('🚂 Railway server entry point loaded');
logger.info('Environment check', {
  nodeEnv: process.env.NODE_ENV,
  port: process.env.PORT,
  voiceStreaming: process.env.ENABLE_VOICE_STREAMING,
  baseUrl: process.env.BASE_URL,
  voiceWsUrl: process.env.VOICE_WS_URL || '(not set)',
  hasDatabase: !!process.env.DATABASE_URL,
  hasOpenAI: !!process.env.OPENAI_API_KEY,
  hasTwilio: !!process.env.TWILIO_ACCOUNT_SID,
  regions: getRegionalConfigSummary(),
});

// Railway-specific health check
const enableVoiceStreaming = process.env.ENABLE_VOICE_STREAMING !== 'false';
const hasBaseUrl = !!process.env.BASE_URL;
const isVercel = Boolean(
  process.env.VERCEL ||
  process.env.VERCEL_URL ||
  process.env.VERCEL_ENV ||
  process.env.NEXT_PUBLIC_VERCEL_URL,
);

if (isVercel) {
  logger.warn('⚠️  Vercel environment detected on Railway! This should not happen.');
  logger.warn('⚠️  Check for VERCEL, VERCEL_URL, VERCEL_ENV, or NEXT_PUBLIC_VERCEL_URL environment variables');
}

if (!enableVoiceStreaming) {
  logger.warn('⚠️  ENABLE_VOICE_STREAMING is set to "false"');
  logger.warn('⚠️  Realtime voice will not work. Set ENABLE_VOICE_STREAMING=true in Railway environment variables');
} else {
  logger.info('✅ ENABLE_VOICE_STREAMING is enabled');
}

if (!hasBaseUrl) {
  logger.warn('⚠️  BASE_URL is not set');
  logger.warn('⚠️  Set BASE_URL to your Railway URL (e.g., https://your-app.up.railway.app)');
} else {
  logger.info('✅ BASE_URL is set', { baseUrl: process.env.BASE_URL });
}

if (enableVoiceStreaming && hasBaseUrl && !isVercel) {
  logger.info('✅ Realtime voice streaming should be available');
  logger.info('📋 Twilio webhook should point to:', {
    inbound: `${process.env.BASE_URL}/api/voice/inbound`,
    websocket: process.env.VOICE_WS_URL || `${process.env.BASE_URL?.replace(/^https?/, 'wss')}/ws/voice`,
  });
} else {
  logger.warn('⚠️  Realtime voice streaming may not be available');
  logger.warn('⚠️  Check: ENABLE_VOICE_STREAMING, BASE_URL, and Vercel env vars');
}

logger.info('✅ Railway server initialized successfully');

