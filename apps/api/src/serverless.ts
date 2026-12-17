/**
 * Vercel Serverless Function Entry Point
 * Exports the Express app for Vercel's serverless environment
 * 
 * NOTE: WebSocket support is limited in Vercel serverless functions.
 * For production real-time voice, consider:
 * 1. Using Vercel Edge Functions (beta)
 * 2. Deploying WebSocket server separately (Railway, Fly.io, etc.)
 * 3. Using Vercel's max duration (300s) for short calls
 */

import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createLogger } from '../../../packages/common/src/logger';
import { webhookRoutes } from './routes/webhooks';
import { dashboardRoutes } from './routes/dashboard';
import voiceRoutes from './routes/voice';
import { authRoutes } from './routes/auth';
import { campaignRoutes } from './routes/campaigns';
import playgroundRoutes from './routes/playground';
import chatRoutes from './routes/chat';
import { evalRouter } from './routes/evals';
import { feedbackRoutes } from './routes/feedback';
import { adminRoutes } from './routes/admin';
import { reviewRoutes } from './routes/reviews';
import devRoutes from './routes/dev';
import { langsmithRouter } from './routes/langsmith';
import { cronRoutes } from './routes/cron';
import protocolRoutes from './routes/protocols';
import patientsRoutes from './routes/patients';
import demoRequestRoutes from './routes/demo-request';
import { applyCorsHeaders } from './lib/cors';
import { initRuntimeLogDbSink } from './lib/runtime-log-db-sink';
import { initLlmUsageDbSink } from './lib/llm-usage-db-sink';
import { initOpsSignals } from './lib/ops-watchdog';
import { isFeatureEnabled } from './lib/feature-flags';
import { isWcmPilotRuntime } from './lib/pilot-runtime';
import { requirePhotoTextTwilioSignature, requireTwilioSignature } from './middleware/twilio-signature';

if (isWcmPilotRuntime()) {
  throw new Error('The wcm-pilot runtime requires the long-lived server entrypoint; serverless.ts is unsupported.');
}

const logger = createLogger('api-server');
initRuntimeLogDbSink();
initLlmUsageDbSink();
// OpenAI out-of-credits failures feed the ops watchdog (Nov 17, 2026).
initOpsSignals();
const app = express();

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS Middleware
app.use((req, res, next) => {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }

  next();
});

// Request logging middleware

// Request logging middleware
app.use((req, _res, next) => {
  logger.info(`${req.method} ${req.path}`, {
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  next();
});

// Health check route
app.get('/health', async (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'HF Care Companion API',
  });
});

// API routes
// Twilio is the only legitimate caller, and since Nov 16, 2026 it must prove it:
// every callback needs a valid Twilio signature (enforced by default; see
// TWILIO_SIGNATURE_MODE). The forged-SMS hole (impersonating a patient's texts)
// was on this host too.
app.use('/webhooks', requireTwilioSignature, requirePhotoTextTwilioSignature, webhookRoutes);
app.use('/api/auth', authRoutes); // Auth routes (login, register)
app.use('/api/langsmith', langsmithRouter); // LangSmith runs and experiments (before /api to avoid conflicts)
app.use('/api/voice', voiceRoutes); // Mount voice routes
app.use('/api/playground', playgroundRoutes); // HTTP fallback for playground when WebSocket unavailable
app.use('/api/chat', chatRoutes); // Public chat fallback routes
app.use('/api/campaigns', campaignRoutes); // Campaign scheduler routes
app.use('/api/evals', evalRouter);
app.use('/api/feedback', feedbackRoutes); // Message feedback for playground ratings
app.use('/api/admin', adminRoutes); // Admin routes for user management
app.use('/api/reviews', reviewRoutes); // Completed conversation QA review workflow
if (process.env.NODE_ENV === 'development' || isFeatureEnabled('FEATURE_DEV_PATIENT_TOOLS')) {
  app.use('/api/dev', devRoutes); // Local/dev-only patient time travel and checkpoints
} else {
  logger.info('Dev patient tools disabled');
}
app.use('/api/cron', cronRoutes); // Cron job endpoints for Vercel Cron
app.use('/api/protocols', protocolRoutes); // Protocol management routes
app.use('/api/patients', patientsRoutes); // Patient management routes
app.use('/api/demo-request', demoRequestRoutes); // Public landing page demo request route
app.use('/dashboard', dashboardRoutes); // Mount at /dashboard for legacy support
app.use('/api', dashboardRoutes); // Mount at /api for dashboard API (will require auth) - MUST BE LAST

// Note: WebSocket endpoint (/ws/voice) is not available in serverless mode
// For streaming voice, use local development server or deploy WebSocket server separately

// Serve TTS audio files
const ttsPath = path.join(process.cwd(), 'tmp', 'tts');
app.use('/tts', express.static(ttsPath));
logger.info('TTS audio serving enabled', { path: ttsPath });

// Serve React dashboard static files
// On Vercel: frontend is at apps/dashboard/dist relative to project root
// In local dist: frontend is at dist/apps/api/frontend
const frontendDistPath = process.env.VERCEL 
  ? path.join(process.cwd(), 'apps/dashboard/dist')
  : path.join(__dirname, '../frontend');
const indexPath = path.join(frontendDistPath, 'index.html');

logger.info('Frontend paths', { frontendDistPath, indexPath, isVercel: !!process.env.VERCEL });

// Serve assets with long-term caching
app.use('/assets', express.static(path.join(frontendDistPath, 'assets'), {
  maxAge: '1y',
  immutable: true,
}));
app.get('/vite.svg', (_req, res) => res.sendFile(path.join(frontendDistPath, 'vite.svg')));
app.get('/logo.png', (_req, res) => res.sendFile(path.join(frontendDistPath, 'logo.png')));
app.use(express.static(frontendDistPath, { index: false }));

// Serve legacy static files from public directory
const legacyPublicPath = path.join(__dirname, '../../../public');
app.use('/public', express.static(legacyPublicPath));

// Legacy routes for opt-in/consent pages
app.get(['/opt-in', '/consent'], (_req, res) => {
  const filePath = path.join(legacyPublicPath, 'opt-in/consent.html');
  res.sendFile(filePath);
});

// React SPA routes - serve index.html for client-side routing
const serveReactApp = (_req: express.Request, res: express.Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(indexPath);
};

// Root redirect
app.get('/', (_req, res) => {
  res.redirect('/dashboard');
});

// Specific SPA routes for client-side routing
app.get('/dashboard', serveReactApp);
app.get('/patients', serveReactApp);
app.get('/patient/:id', serveReactApp);
app.get('/analytics', serveReactApp);
app.get('/calendar', serveReactApp);
app.get('/patient-app', serveReactApp);
app.get('/chat', serveReactApp);
app.get('/landing', serveReactApp);
app.get('/login', serveReactApp);
app.get('/langsmith', serveReactApp);
app.get('/evals', serveReactApp);

// Catch-all route for client-side routing in the React SPA.
// Serve index.html for any path that does NOT start with these server routes.
app.get(/^(?!\/(api|webhooks|tts|assets|vite\.svg|logo\.png|public)\b).*/, serveReactApp);

// Error handling middleware
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error('Unhandled error', err, {
    path: req.path,
    method: req.method,
  });
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : 'An error occurred',
  });
});

// Export the Express app for Vercel
export default app;
