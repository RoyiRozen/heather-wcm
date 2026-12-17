/**
 * Express API Server
 * Main server for Twilio webhooks and dashboard API
 */

import 'dotenv/config';
import {
  applyRegionalEnvironmentDefaults,
  getRegionalConfigSummary,
} from '../../../packages/common/src/region-config';
import express from 'express';

applyRegionalEnvironmentDefaults();
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { testConnection } from '../../../packages/storage/src/db';
import { createLogger, getRecentLogs } from '../../../packages/common/src/logger';
import { getReleaseIdentity } from '../../../packages/common/src/build-info';
import { initErrorTracking, captureException } from '../../../packages/common/src/error-tracking';
import { webhookRoutes } from './routes/webhooks';
import { dashboardRoutes } from './routes/dashboard';
import voiceRoutes from './routes/voice';
import { authRoutes } from './routes/auth';
import { campaignRoutes } from './routes/campaigns';
import { twilioWebhookRateLimit, publicApiRateLimit } from './middleware/rate-limit';
import { RealtimeVoiceServer } from './ws/realtime';
import { DashboardWebSocketServer, dashboardEvents } from './ws/dashboard';
import { setDashboardEventsEmitter, startCrossProcessEscalationBridge } from './lib/escalation-events';
import { registerLiveReasoningPublisher } from './lib/live-reasoning';
import { setCallTaskEmitter } from './lib/call-tasks/tracker';
import { setCallHintEmitter } from './lib/call-hints/tracker';
import { setDischargePhotoEmitter, setDischargePhotoLiveDelivery } from './lib/discharge-photos/emitter';
import { resolveEdRedFlagsForAuditRun } from './lib/ed-audit-red-flags';
import { setEdRedFlagResolver, setSymptomCheckAuditResolver } from '../../../packages/triage/src/conversation-safety-audit';
import { resolveSymptomChecksForAuditRun } from './lib/symptom-check/audit';
import { adminRoutes } from './routes/admin';
import { adminProtocolControlsRoutes } from './routes/admin-protocol-controls';
import { deployReadinessRoutes } from './routes/deploy-readiness';
import { registerLiveCallProbe } from './lib/deploy-readiness';
import { postCallGraceRemainingMs, resolveShutdownTimings } from '../../../packages/common/src/deploy-drain';
import { scheduleBackground, stopBackgroundSchedulers } from './lib/background-scheduler';
import { startInProcessCronJobs } from './lib/in-process-cron-jobs';
import { startSchedulerLeadership, stopSchedulerLeadership } from '../../../packages/storage/src/lib/scheduler-leader';
import { pendingNearTermTimerCount } from '../../../packages/scheduler/src/near-term-patient-callback';
import { adminEdSafetyRoutes } from './routes/admin-ed-safety';
import { adminSettingCheckRoutes } from './routes/admin-setting-check';
import { runtimeCapabilitiesRoutes } from './routes/runtime-capabilities';
import { refuseWhenTelephonyOff, TELEPHONY_STARTING_ROUTES } from './middleware/telephony-off';
import { logSettingNameProblemsAtBoot } from './lib/setting-name-check';
import { studyWrapUpRoutes } from './routes/study-wrap-up';
import { studyAssessmentRoutes } from './routes/study-assessment';
import { reviewRoutes } from './routes/reviews';
import { promptProposalRoutes } from './routes/prompt-proposals';
import { notificationRoutes } from './routes/notifications';
import clinicianFeedbackRoutes from './routes/clinician-feedback';
import { initializeRAG } from '../../../packages/models/src/rag';
import { initializeProtocolExecutor, stopProtocolExecutor } from '../../../packages/scheduler/src/protocol-executor';
import { processDuePatientMemoryV2 } from '../../../packages/triage/src/patient-memory-v2';
import protocolRoutes from './routes/protocols';
import patientsRoutes from './routes/patients';
import callsRoutes from './routes/calls';
import { applyCorsHeaders } from './lib/cors';
import posthog from './lib/posthog';
import { initRuntimeLogDbSink } from './lib/runtime-log-db-sink';
import { initLlmUsageDbSink } from './lib/llm-usage-db-sink';
import { initOpsSignals } from './lib/ops-watchdog';
import { ctpWaveFlagSnapshot, isFeatureEnabled, isPilotMode } from './lib/feature-flags';
import { assertRuntimeConfiguration, isRuntimeSurfaceEnabled, isWcmPilotRuntime } from './lib/pilot-runtime';
import reportingRoutes from './routes/reporting';
import { cadenceRecommendationRoutes } from './routes/cadence-recommendations';
import { careSettingsRoutes } from './routes/care-settings';
import { followupDestinationsRoutes } from './routes/followup-destinations';
import { investigatorsRoutes } from './routes/investigators';
import { clinicalStudioRoutes } from './routes/clinical-studio';
import { judgeVolumeRoutes } from './routes/judge-volume';
import { edContentGapsRoutes } from './routes/ed-content-gaps';
import { warmEdKnowledgeSemanticIndex } from './lib/ed-knowledge/semantic';
import { edEpisodesRoutes } from './routes/ed-episodes';
import { heatherActivityRoutes } from './routes/heather-activity';
import { billingSimulationRoutes } from './routes/billing-simulation';
import { edEpisodeSimulationRoutes } from './routes/ed-episode-simulation';
import { appointmentFollowupRoutes } from './routes/appointment-followups';
import { sdohCodeRoutes } from './routes/sdoh-codes';
import patientSummaryRoutes from './routes/patient-summaries';
import { dischargePhotoRoutes } from './routes/discharge-photos';
import { enrollmentScanRoutes } from './routes/enrollment-scans';
import { callPlanRoutes } from './routes/call-plan';
import { ehrConnectionRoutes } from './routes/ehr-connections';
import { careLoopRoutes } from './routes/care-loops';
import { callTaskRoutes } from './routes/call-tasks';
import { callThinkingRoutes } from './routes/call-thinking';
import { nurseLineRoutes, nurseLineVoiceRoutes } from './routes/nurse-line';
import { callHintRoutes } from './routes/call-hints';
import { registerCareLoopPostContactHook } from './lib/care-loops/post-contact';
import { writeContactNoteAfterContact } from './lib/ehr/writer';
import { cadenceRoutes } from './routes/cadence';
import { symptomCheckRoutes } from './routes/symptom-checks';
import { callSupervisionRoutes } from './routes/call-supervision';
import { requirePhotoTextTwilioSignature, requireTwilioSignature } from './middleware/twilio-signature';

const runtimeProfile = assertRuntimeConfiguration();

// Initialize error tracking (can be connected to Sentry/Datadog in production)
initErrorTracking({
  environment: process.env.NODE_ENV || 'development',
  enabled: process.env.ERROR_TRACKING_ENABLED !== 'false',
});

const logger = createLogger('api-server');
initRuntimeLogDbSink();
initLlmUsageDbSink();
// OpenAI out-of-credits failures feed the ops watchdog (Nov 17, 2026).
initOpsSignals();
logger.info('Regional defaults (demo latency)', getRegionalConfigSummary());
const app = express();
const PORT = process.env.PORT || 3000;

// H2: trust the single proxy hop (Railway / Vercel) so req.ip reflects the real
// client IP in rate-limit keys and logs. Do NOT set this to `true` — that trusts
// arbitrary X-Forwarded-For entries and lets callers forge IPs.
app.set('trust proxy', 1);

/**
 * Debug endpoint for recent application logs.
 *
 * SECURITY (H4): we used to read ?key=... from the query string. That put the
 * admin key into every access log, browser history, proxy log, and PostHog
 * autocapture payload. We now require the admin key in the Authorization
 * header (Bearer) and redact log lines that look like they contain secrets.
 */
app.get('/debug/logs', (req, res) => {
  if (!isRuntimeSurfaceEnabled('privileged-diagnostics')) {
    res.status(404).send('Not found');
    return;
  }
  res.setHeader('Cache-Control', 'no-store');

  const adminKey = process.env.ADMIN_KEY;
  // If ADMIN_KEY is not configured we hard-404 in every environment. The old
  // behavior of allowing unauth access in dev is now gated on NODE_ENV=development.
  if (!adminKey) {
    if (process.env.NODE_ENV !== 'development') {
      res.status(404).send('Not found');
      return;
    }
  } else {
    const authHeader = req.headers.authorization ?? '';
    const parts = authHeader.split(' ');
    const provided = parts.length === 2 && parts[0] === 'Bearer' ? parts[1] : '';
    let match = false;
    try {
      match =
        provided.length === adminKey.length &&
        crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(adminKey));
    } catch {
      match = false;
    }
    if (!match) {
      res.status(403).send('Forbidden');
      return;
    }
  }

  const logs = getRecentLogs();
  const SECRET_FIELD = /(authorization|password|api[-_]?key|token|secret|cookie)\b[^,}]{0,200}/gi;
  const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._-]+/gi;
  const redacted = logs.map((line) =>
    line.replace(SECRET_FIELD, '$1=[REDACTED]').replace(BEARER_TOKEN, 'Bearer [REDACTED]')
  );
  res.setHeader('Content-Type', 'text/plain');
  res.send(redacted.join('\n'));
});

// Security headers (Medium). CSP is intentionally forgiving for now because
// the SPA loads fonts/images from Vercel Blob + Tailwind + OpenAI voice URLs;
// we tighten it incrementally via a follow-up.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    frameguard: { action: 'deny' },
  })
);

// Parse cookies so visitor-cookie.ts can read `heather_vid`. Mounted before
// routes so every handler sees req.cookies populated.
app.use(cookieParser());

// OpenAI Voice Lab webhook signature verification needs the raw request body.
if (isRuntimeSurfaceEnabled('voice-lab')) {
  app.use('/api/voice-lab/openai/sip', express.raw({ type: 'application/json', limit: '1mb' }));
}

// Stripe webhook signature verification also needs the raw request body.
if (isRuntimeSurfaceEnabled('stripe-webhook')) {
  app.use('/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }));
}

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.use((req, res, next) => {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }

  next();
});

// Skip WebSocket upgrade requests - let the ws library handle them
app.use((req, _res, next) => {
  if (req.headers.upgrade === 'websocket') {
    // Don't process WebSocket upgrade requests through Express
    return;
  }
  next();
});

// Request logging middleware
app.use((req, _res, next) => {
  logger.info(`${req.method} ${req.path}`, {
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  next();
});

const healthMetadata = {
  service: 'medcomm-api',
  runtimeProfile,
  release: getReleaseIdentity(),
};

async function databaseIsReady(): Promise<boolean> {
  return Promise.race([
    testConnection(),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
  ]).catch(() => false);
}

// WCM liveness deliberately avoids dependencies and operational diagnostics.
// Preserve the legacy deployment's dependency-aware response until that path is
// retired separately.
app.get('/health', async (_req, res) => {
  if (!isWcmPilotRuntime()) {
    const startTime = Date.now();
    const databaseReady = await databaseIsReady();
    const responseTime = Date.now() - startTime;
    res.status(databaseReady ? 200 : 503).json({
      status: databaseReady ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      service: 'HF Care Companion API',
      runtimeProfile,
      database: databaseReady ? 'connected' : 'unavailable',
      websockets: process.env.ENABLE_VOICE_STREAMING !== 'false' ? 'enabled' : 'disabled',
      responseTime: `${responseTime}ms`,
      // Deploy canary: git SHA of the running build + whether the voice-dev-mode
      // flag reaches this process. Lets `curl /health` verify exactly what is live.
      commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) || process.env.GIT_COMMIT?.slice(0, 7) || 'unknown',
      voiceDevMode: isFeatureEnabled('FEATURE_VOICE_DEV_MODE'),
      ctpWaveFlags: ctpWaveFlagSnapshot(),
    });
    return;
  }

  res.setHeader('Cache-Control', 'no-store');
  // voiceDevMode surfaces whether FEATURE_VOICE_DEV_MODE is actually reaching
  // this (the API/voice) process — the definitive check for the dev-mode gate.
  res.status(200).json({
    status: 'ok',
    ...healthMetadata,
    voiceDevMode: isFeatureEnabled('FEATURE_VOICE_DEV_MODE'),
    ctpWaveFlags: ctpWaveFlagSnapshot(),
  });
});

// Readiness is dependency-aware but reveals only the aggregate admission state.
app.get('/ready', async (_req, res) => {
  const ready = await databaseIsReady();

  res.setHeader('Cache-Control', 'no-store');
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    ...healthMetadata,
  });
});

// API routes. WCM pilot exposure is an allowlisted runtime contract rather
// than a promise that disabled handlers will reject requests internally.
if (isRuntimeSurfaceEnabled('stripe-webhook')) {
  const { stripeWebhookRoutes } = require('./routes/billing') as typeof import('./routes/billing');
  app.use('/webhooks/stripe', stripeWebhookRoutes);
}
app.use('/webhooks', requireTwilioSignature, requirePhotoTextTwilioSignature, twilioWebhookRateLimit, webhookRoutes);
app.use('/api/auth', authRoutes); // Auth routes (login, register)
if (isRuntimeSurfaceEnabled('langsmith')) {
  const { langsmithRouter } = require('./routes/langsmith') as typeof import('./routes/langsmith');
  app.use('/api/langsmith', langsmithRouter);
}
app.use('/api/voice/nurse-line', nurseLineVoiceRoutes); // Nurse line Twilio callbacks (FEATURE_NURSE_LIVE_CALLS); before the general voice router.
app.post([...TELEPHONY_STARTING_ROUTES], refuseWhenTelephonyOff); // TELEPHONY=off (wcm-pilot): calls and texts answer 409 before any work
app.use('/api/voice', voiceRoutes); // Mount voice routes
if (isFeatureEnabled('FEATURE_COORDINATOR_BOOKING')) {
  // Coordinator booking: Twilio webhooks for the outbound coordinator call.
  // Public (token-gated) like the voice webhooks; mounted before auth.
  const { coordinatorCallRoutes } = require('./routes/coordinator-call') as typeof import('./routes/coordinator-call');
  app.use('/api/coordinator-call', coordinatorCallRoutes);
}
{
  // Our own test office (OFFICE_TEST_LINE_ENABLED): a Twilio phone tree for
  // testing office-call menus, hold and voicemail. The router answers 404 when
  // the switch is off or in wcm-pilot, and requires Twilio's signature.
  const { testOfficeRoutes, TEST_OFFICE_BASE_PATH } = require('./routes/test-office') as typeof import('./routes/test-office');
  app.use(TEST_OFFICE_BASE_PATH, testOfficeRoutes);
  // Office calls with OFFICE_PHONE_NAV_MODE=on: the <Connect action> Twilio
  // requests when a bridge closes its stream (press keys, voicemail, hang up).
  // Signature + signed token required; with the setting off nothing points here.
  const { officeCallRoutes } = require('./routes/office-call') as typeof import('./routes/office-call');
  app.use('/api/office-call', officeCallRoutes);
}
if (isRuntimeSurfaceEnabled('voice-lab')) {
  const voiceLabRoutes = require('./routes/voice-lab').default as typeof import('./routes/voice-lab').default;
  app.use('/api/voice-lab', voiceLabRoutes);
}
if (isRuntimeSurfaceEnabled('playground')) {
  const playgroundRoutes = require('./routes/playground').default as typeof import('./routes/playground').default;
  app.use('/api/playground', publicApiRateLimit, playgroundRoutes);
}
if (isRuntimeSurfaceEnabled('public-chat')) {
  const chatRoutes = require('./routes/chat').default as typeof import('./routes/chat').default;
  app.use('/api/chat', chatRoutes);
}
app.use('/api/campaigns', campaignRoutes); // Campaign scheduler routes
if (isRuntimeSurfaceEnabled('evals')) {
  const { evalRouter } = require('./routes/evals') as typeof import('./routes/evals');
  app.use('/api/evals', evalRouter);
}
if (isRuntimeSurfaceEnabled('feedback')) {
  const { feedbackRoutes } = require('./routes/feedback') as typeof import('./routes/feedback');
  app.use('/api/feedback', feedbackRoutes);
}
app.use('/api/ops/deploy-readiness', deployReadinessRoutes); // Is this a safe moment to deploy? Counts only; admin or the cron secret (header)
app.use('/api/admin/protocol-controls', adminProtocolControlsRoutes); // Bulk pause / resume / cancel of every patient protocol (outbound call+SMS kill switch); mounted before the general admin router
app.use('/api/admin/ed-safety', adminEdSafetyRoutes); // ED pilot program: per-org ED on-call roster (and ED active hours); mounted before the general admin router
app.use('/api/runtime-capabilities', runtimeCapabilitiesRoutes); // Is the phone on? (TELEPHONY=off in wcm-pilot greys out Call and Message)
app.use('/api/admin/setting-check', adminSettingCheckRoutes); // Settings ignored because their name is wrong (names only); mounted before the general admin routes
app.use('/api/admin', adminRoutes); // Admin routes for user management
app.use('/api/reviews', reviewRoutes); // Completed conversation QA review workflow
app.use('/api/prompt-proposals', promptProposalRoutes); // Clinician prompt-revision proposals (Protocol step 8)
app.use('/api/notifications', notificationRoutes); // Durable role-addressed dashboard pings
app.use('/api/clinician-feedback', clinicianFeedbackRoutes); // Clinician input layer: Test Lab feedback → triage → Product Feedback board
if (isRuntimeSurfaceEnabled('dev-tools') && (process.env.NODE_ENV === 'development' || isFeatureEnabled('FEATURE_DEV_PATIENT_TOOLS'))) {
  // Live call supervision SYNTHETIC demo (fake adapters; flag on + local database only).
  // Mounted before /api/dev so its own guards answer first.
  const { devCallSupervisionRoutes } = require('./routes/dev-call-supervision') as typeof import('./routes/dev-call-supervision');
  app.use('/api/dev/call-supervision', devCallSupervisionRoutes);
  const devRoutes = require('./routes/dev').default as typeof import('./routes/dev').default;
  app.use('/api/dev', devRoutes); // Local/dev-only patient time travel and checkpoints
} else {
  logger.info('Dev patient tools disabled');
}
if (isRuntimeSurfaceEnabled('http-cron')) {
  const { cronRoutes } = require('./routes/cron') as typeof import('./routes/cron');
  app.use('/api/cron', cronRoutes);
}
app.use('/api/protocols', protocolRoutes); // Protocol management routes
app.use('/api/patients', patientsRoutes); // Patient management API routes
app.use('/api/calls', callsRoutes); // Call SID → patient/transcript/recording lookup (CC-4)
if (isRuntimeSurfaceEnabled('study-data-entry')) {
  const transcriptReviewRoutes = require('./routes/transcript-reviews').default as typeof import('./routes/transcript-reviews').default;
  const studyMetricsRoutes = require('./routes/study-metrics').default as typeof import('./routes/study-metrics').default;
  app.use('/api/transcript-reviews', transcriptReviewRoutes);
  app.use('/api/study-metrics', studyMetricsRoutes);
}
app.use('/api/cadence-recommendations', cadenceRecommendationRoutes); // Post-call cadence reasoning (clinician accept/override)
if (isRuntimeSurfaceEnabled('b2c-signup')) {
  const { signupRoutes } = require('./routes/signup') as typeof import('./routes/signup');
  app.use('/api/signup', signupRoutes);
}
if (isRuntimeSurfaceEnabled('consumer')) {
  // Consumer Heather (2026-08-17): phone-first signup, connections, goals.
  // The router itself 503s unless FEATURE_CONSUMER_AGENT is on.
  const { consumerRoutes } = require('./routes/consumer') as typeof import('./routes/consumer');
  app.use('/api/consumer', consumerRoutes);
}
if (isRuntimeSurfaceEnabled('public-acquisition')) {
  // QR discharge onboarding (2026-09-27): /join creates a pending patient.
  // The router itself 503s unless FEATURE_QR_ONBOARDING is on.
  const { joinRoutes } = require('./routes/join') as typeof import('./routes/join');
  app.use('/api/join', joinRoutes);
  // Tester workflow (2026-11-22): the public /try page. A no-login tester plays
  // one synthetic ED patient through two Heather calls and gives feedback.
  // The router itself 404s unless FEATURE_TESTER_WORKFLOW is on.
  const { testerRoutes } = require('./routes/tester') as typeof import('./routes/tester');
  app.use('/api/tester', testerRoutes);
}
if (isRuntimeSurfaceEnabled('partner-enrollment')) {
  const partnerRoutes = require('./routes/partner').default as typeof import('./routes/partner').default;
  app.use('/api/partner', partnerRoutes);
}
app.use('/api/reporting', reportingRoutes); // Org-scoped escalation/outcomes reporting (pilot measurement)
app.use('/api/care-settings', careSettingsRoutes); // Site care map (escalation destinations per org; admin-managed, read by disposition routing when flagged on)
app.use('/api/followup-destinations', followupDestinationsRoutes); // Per-org follow-up routing destinations (FEATURE_ED_TRANSITIONS; admin-managed)
app.use('/api/investigators', investigatorsRoutes); // Weekly investigator report: recipients, settings, runs (FEATURE_WEEKLY_INVESTIGATOR_REPORT; admin only, off -> 404)
app.use('/api/clinical-studio', clinicalStudioRoutes); // Clinical Studio (FEATURE_CLINICAL_STUDIO; off → 404 except /status)
app.use('/api/judge-volume', judgeVolumeRoutes); // Judge at volume (FEATURE_JUDGE_AT_VOLUME; admin-only, off → 404)
app.use('/api/study-wrap-up', studyWrapUpRoutes); // ED pilot program: Day 7 study wrap-up tasks for the RA (ED_SAFETY_OPS; clinical staff)
app.use('/api/study-assessment', studyAssessmentRoutes); // ED pilot program: the IRB comprehension items export (ED_STUDY_ASSESSMENT, off -> 404; clinical staff)
app.use('/api/ed-knowledge', edContentGapsRoutes); // ED knowledge bank content gaps (FEATURE_ED_KNOWLEDGE_BANK; admin + ED department, off → 404)
app.use('/api/ed-episodes', edEpisodesRoutes); // ED episode closures, plan, teach-back overrides, follow-up export (FEATURE_ED_EPISODE_TRACKING; admin + ED department, off → 404)
app.use('/api/heather-activity', heatherActivityRoutes);
app.use('/api/billing-simulation', billingSimulationRoutes); // Billing simulation (FEATURE_BILLING_SIMULATION; off → 404 except /status). Fictional archetype, no patient data.
app.use('/api/ed-episode-simulation', edEpisodeSimulationRoutes); // ED episode simulation (FEATURE_ED_TRANSITIONS; off → 404 except /status). Fictional archetypes, no patient data.
app.use('/api/appointment-followups', appointmentFollowupRoutes); // Appointment follow-up loop board (FEATURE_APPOINTMENT_FOLLOWUP; off → 404 except /status). Org-scoped.
app.use('/api/discharge-photos', dischargePhotoRoutes); // Discharge photos (FEATURE_DISCHARGE_PHOTOS; off -> 404 except /status). Patient-sent papers + review.
app.use('/api/enrollment-scans', enrollmentScanRoutes); // Enrollment scan (ENROLLMENT_SCAN, on by default; false -> 404 except /status). Staff photograph discharge papers at enrollment.
app.use('/api/call-plan', callPlanRoutes); // Papers-first call plan (FEATURE_ED_CALL_PLAN, off -> 404 except /status). Clinical staff, org-scoped.
app.use('/api/sdoh-codes', sdohCodeRoutes); // SDOH code bank (FEATURE_SDOH_CODE_CAPTURE; off → 404 except /status). Suggestions only; org-scoped.
app.use('/api/patient-summaries', patientSummaryRoutes); // After-call patient summary texts (FEATURE_PATIENT_SUMMARY; off → 404 except /status). Care team only; org-scoped.
app.use('/api/ehr-connections', ehrConnectionRoutes); // EHR connections admin (FEATURE_EHR_FHIR; off → 404 except /status). Never returns a key value.
app.use('/api/care-loops', careLoopRoutes); // Care loops: Discharge plan card, metrics, care-team close/waive/hand-back, one-tap approvals (FEATURE_CARE_LOOPS; off → 404 except /status).
app.use('/api/call-hints', callHintRoutes); // Live call hints in the Patient summary card (FEATURE_LIVE_CALL_HINTS; off → 404 except /status). In memory only.
app.use('/api/nurse-line', nurseLineRoutes); // Nurse line: per-patient switch + org nurse numbers (FEATURE_NURSE_LIVE_CALLS; staff API 404s when off).
app.use('/api/call-tasks', callTaskRoutes); // Live task checklist on the patient profile (FEATURE_CALL_TASK_CHECKLIST; off → 404 except /status).
app.use('/api/call-thinking', callThinkingRoutes); // What Heather had in mind, beside the transcript (FEATURE_CALL_THINKING; off → 404 except /status).
// C7.3: after every reached contact, the contact note goes to the EHR (FEATURE_EHR_FHIR +
// FEATURE_CARE_LOOPS; write mode, host allow-list and the outreach hold are checked inside).
registerCareLoopPostContactHook(async ({ patientId, channel, now }) => {
  await writeContactNoteAfterContact({ patientId, channel, now });
});
app.use('/api/cadence', cadenceRoutes); // Block 29: cadence lens metrics + decision review sampling // Heather Activity Report: per-patient timeline + weekly evidence rollup (read-only)
app.use('/api/symptom-checks', symptomCheckRoutes); // Symptom check chip on the patient profile (FEATURE_SYMPTOM_CHECK; off: 404 except /status). Clinical staff, org-scoped, fixed words only.
app.use('/api/call-supervision', callSupervisionRoutes); // Live call supervision (FEATURE_LIVE_CALL_SUPERVISION; off: 404 except /status). Clinical staff + supervision access rules (org membership always), no-store.
if (isRuntimeSurfaceEnabled('demo-request')) {
  const demoRequestRoutes = require('./routes/demo-request').default as typeof import('./routes/demo-request').default;
  app.use('/api/demo-request', demoRequestRoutes);
}
app.use('/dashboard', dashboardRoutes); // Mount at /dashboard for legacy support
app.use('/api', dashboardRoutes); // Mount at /api for dashboard API (will require auth) - MUST BE LAST

if (isRuntimeSurfaceEnabled('legacy-tts')) {
  const ttsPath = path.join(process.cwd(), 'tmp', 'tts');
  app.use('/tts', express.static(ttsPath));
  logger.info('TTS audio serving enabled', { path: ttsPath });
}

// Serve React dashboard static files
// In production (Railway): files are copied to dist/apps/api/frontend by build script
// In development: files are at apps/dashboard/dist
const dashboardDistPath = path.resolve(__dirname, '../frontend');
const fallbackDistPath = path.resolve(__dirname, '../../../apps/dashboard/dist');
const dashboardDistPathExists = require('fs').existsSync(dashboardDistPath);
const actualDistPath = dashboardDistPathExists ? dashboardDistPath : fallbackDistPath;
logger.info('Dashboard dist path', { path: actualDistPath, isProduction: dashboardDistPathExists });
app.use('/assets', express.static(path.join(actualDistPath, 'assets')));
app.get('/vite.svg', (_req, res) => res.sendFile(path.join(actualDistPath, 'vite.svg')));
app.get('/logo.png', (_req, res) => res.sendFile(path.join(actualDistPath, 'logo.png')));
app.use(express.static(actualDistPath, { index: false }));

if (isRuntimeSurfaceEnabled('legacy-public')) {
  const legacyPublicPath = path.join(__dirname, '../../../public');
  app.use('/public', express.static(legacyPublicPath));
  app.use(express.static(legacyPublicPath));
  app.get(['/opt-in', '/consent'], (_req, res) => {
    res.sendFile(path.join(legacyPublicPath, 'opt-in/consent.html'));
  });
}

// React SPA routes - serve index.html for client-side routing
const serveReactApp = (_req: express.Request, res: express.Response) => {
  // Prevent caching of index.html to ensure users always get the latest version
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  // Use same path resolution as static assets
  const indexPath = path.join(actualDistPath, 'index.html');
  res.sendFile(indexPath);
};

app.get('/', (_req, res) => res.redirect(isWcmPilotRuntime() ? '/login' : '/dashboard'));

if (!isRuntimeSurfaceEnabled('public-acquisition')) {
  app.get(['/landing', '/pricing', '/signup', '/playground', '/analytics', '/evals', '/langsmith', '/voice-lab'], (_req, res) => {
    res.status(404).send('Not found');
  });
  app.get(/^\/(?:patient-app|chat|join|try)(?:\/|$)/, (_req, res) => res.status(404).send('Not found'));
  app.get(/^\/signup\//, (_req, res) => res.status(404).send('Not found'));
}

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
app.get('/admin', serveReactApp);
app.get('/langsmith', serveReactApp);
app.get('/evals', serveReactApp);

// Catch-all route for client-side routing in the React SPA.
// Use a RegExp to avoid path-to-regexp parsing errors on wildcards.
// This serves the React app for any path that does NOT start with these server routes.
// IMPORTANT: Must exclude /ws to allow WebSocket connections to work!
app.get(/^(?!\/(api|webhooks|tts|assets|vite\.svg|logo\.png|public|ws)\b).*/, (req, res) => {
  // If the request is for a webhook or API route that was not handled above,
  // do NOT serve the React app (prevents 64KB+ HTML responses to Twilio)
  if (req.path.startsWith('/api') || req.path.startsWith('/webhooks')) {
    res.status(404).json({ error: 'Route not found' });
    return;
  }
  serveReactApp(req as unknown as express.Request, res as unknown as express.Response);
});

// Error handling middleware with error tracking
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // Capture exception with context for monitoring
  captureException(err, {
    action: `${req.method} ${req.path}`,
    userId: (req as any).user?.id,
  });

  const userId = (req as any).user?.id;
  posthog.captureException(err, userId, {
    path: req.path,
    method: req.method,
  });

  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined,
  });
});

// Create HTTP server for WebSocket support
const server = http.createServer(app);

// Initialize WebSocket servers with noServer mode
// This allows us to manually handle the upgrade event and bypass Express middleware
let realtimeVoiceServer: RealtimeVoiceServer | null = null;
// GPT-Live engine (/ws/voice-live): every phone call. /ws/voice is the rollback.
let liveVoiceServer: InstanceType<typeof import('./ws/live').LiveVoiceServer> | null = null;
let webRealtimeServer: InstanceType<typeof import('./ws/web-client').WebRealtimeServer> | null = null;
let voiceLabRealtimeServer: InstanceType<typeof import('./voice-lab/ws').VoiceLabRealtimeServer> | null = null;
let clinicCallRealtimeServer: InstanceType<typeof import('./ws/clinic-call').ClinicCallRealtimeServer> | null = null;
let coordinatorCallRealtimeServer: InstanceType<typeof import('./ws/coordinator-call').CoordinatorCallRealtimeServer> | null = null;
let dashboardWebSocketServer: DashboardWebSocketServer | null = null;

if (process.env.ENABLE_VOICE_STREAMING !== 'false') {
  realtimeVoiceServer = new RealtimeVoiceServer();
  const { setGlobalRealtimeVoiceServer } = require('./ws/realtime') as typeof import('./ws/realtime');
  setGlobalRealtimeVoiceServer(realtimeVoiceServer);
  {
    const { LiveVoiceServer } = require('./ws/live') as typeof import('./ws/live');
    liveVoiceServer = new LiveVoiceServer();
  }
  if (isRuntimeSurfaceEnabled('browser-voice-websocket')) {
    const { WebRealtimeServer } = require('./ws/web-client') as typeof import('./ws/web-client');
    webRealtimeServer = new WebRealtimeServer();
  }
  if (isRuntimeSurfaceEnabled('voice-lab-websocket')) {
    const { VoiceLabRealtimeServer } = require('./voice-lab/ws') as typeof import('./voice-lab/ws');
    voiceLabRealtimeServer = new VoiceLabRealtimeServer();
  }
  if (isFeatureEnabled('FEATURE_CONSUMER_AGENT')) {
    // Consumer Heather clinic calls (Wave 5): dedicated Twilio ↔ OpenAI Realtime bridge.
    const { ClinicCallRealtimeServer } = require('./ws/clinic-call') as typeof import('./ws/clinic-call');
    clinicCallRealtimeServer = new ClinicCallRealtimeServer();
  }
  if (isFeatureEnabled('FEATURE_COORDINATOR_BOOKING')) {
    // Coordinator/navigator booking calls: dedicated Twilio ↔ OpenAI Realtime bridge.
    const { CoordinatorCallRealtimeServer } = require('./ws/coordinator-call') as typeof import('./ws/coordinator-call');
    coordinatorCallRealtimeServer = new CoordinatorCallRealtimeServer();
  }
  logger.info('Realtime voice WebSocket server enabled', {
    browserVoice: Boolean(webRealtimeServer),
    voiceLab: Boolean(voiceLabRealtimeServer),
  });
} else {
  logger.info('⚠️  Realtime Voice WebSocket Servers disabled (ENABLE_VOICE_STREAMING=false)');
}

// Deploy readiness (GET /api/ops/deploy-readiness): the calls a restart would
// cut live in this process's memory, so this process answers for them.
let shutdownDrainStarted = false;
registerLiveCallProbe(() => ({
  phone: (realtimeVoiceServer?.getActiveSessions() ?? 0) + (liveVoiceServer?.getActiveSessions() ?? 0),
  browser: webRealtimeServer?.getActiveSessions() ?? 0,
  office: (clinicCallRealtimeServer?.getActiveCalls() ?? 0) + (coordinatorCallRealtimeServer?.getActiveCalls() ?? 0),
  callbackTimers: pendingNearTermTimerCount(),
  draining: shutdownDrainStarted,
}));

// Always enable Dashboard WebSocket for real-time escalation updates
dashboardWebSocketServer = new DashboardWebSocketServer();
setDashboardEventsEmitter(dashboardEvents); // Register emitter for escalation events
// Escalations raised on another process (the Vercel SMS webhook, /api/cron/*)
// have no socket there; announce them to the dashboards connected here.
void startCrossProcessEscalationBridge().catch((error) => {
  logger.error('Failed to start the cross-process escalation bridge (non-blocking)', error);
});
// ED transitions G4 (dark behind FEATURE_ED_TRANSITIONS): the live reasoning
// pane subscribes to the Heather action writer and to the existing
// escalation:created seam. Every emit is flag-gated inside the module.
void registerLiveReasoningPublisher(dashboardEvents).catch((error) => {
  logger.error('Failed to register the live reasoning publisher (non-blocking)', error);
});
// Live task checklist (dark behind FEATURE_CALL_TASK_CHECKLIST): the per-call
// tracker publishes `call_task:update` here; with the flag off it never attaches.
setCallTaskEmitter(dashboardEvents);
// Live call hints (dark behind FEATURE_LIVE_CALL_HINTS): the per-call tracker
// publishes `call_hints:update` here; with the flag off it never attaches.
setCallHintEmitter(dashboardEvents);
// Discharge photos (dark behind FEATURE_DISCHARGE_PHOTOS): the worker publishes
// `discharge_photo:update` here, and reaches a live call in this process
// through the voice server's fast path. The worker never imports realtime.ts.
setDischargePhotoEmitter(dashboardEvents);
setDischargePhotoLiveDelivery((patientId) => {
  const { getGlobalRealtimeVoiceServer } = require('./ws/realtime') as typeof import('./ws/realtime');
  return getGlobalRealtimeVoiceServer()?.deliverDischargePhotoUpdate(patientId) ?? 0;
});
// ED transitions 5.4 (dark behind FEATURE_ED_TRANSITIONS): the deferred safety
// audit's ED red-flag lists. `packages/scheduler` drives the in-process audit
// pass and cannot import apps/api, so the resolver is registered once here; the
// Vercel cron route passes the same function directly. Resolves to null for
// every non-ED patient and with the flag off, so the audit prompt is unchanged.
setEdRedFlagResolver(resolveEdRedFlagsForAuditRun);
// FEATURE_SYMPTOM_CHECK (dark): the audit's symptom check rows; null with the flag off (prompt unchanged).
setSymptomCheckAuditResolver(resolveSymptomChecksForAuditRun);
logger.info('✅ Dashboard WebSocket Server enabled');

// CRITICAL: Manually handle upgrade events to bypass Express middleware
// This is necessary because Express intercepts all requests including WebSocket upgrades
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url || '', `http://${request.headers.host}`).pathname;

  logger.info('HTTP Upgrade request received', { pathname, url: request.url });

  // Route to appropriate WebSocket server based on path
  const liveEngineRequested =
    pathname === '/ws/voice-live' ||
    // Dev/eval convenience (the voice simulator): /ws/voice?engine=live.
    (pathname === '/ws/voice' &&
      process.env.NODE_ENV !== 'production' &&
      new URL(request.url || '', `http://${request.headers.host}`).searchParams.get('engine') === 'live');
  if (liveEngineRequested && liveVoiceServer) {
    liveVoiceServer.handleUpgrade(request, socket, head);
  } else if (pathname === '/ws/voice' && realtimeVoiceServer) {
    realtimeVoiceServer.handleUpgrade(request, socket, head);
  } else if (pathname === '/ws/voice-lab' && voiceLabRealtimeServer) {
    voiceLabRealtimeServer.handleUpgrade(request, socket, head);
  } else if (pathname === '/ws/clinic-call' && clinicCallRealtimeServer) {
    clinicCallRealtimeServer.handleUpgrade(request, socket, head);
  } else if (pathname === '/ws/coordinator-call' && coordinatorCallRealtimeServer) {
    coordinatorCallRealtimeServer.handleUpgrade(request, socket, head);
  } else if (pathname === '/ws/web-client' && webRealtimeServer) {
    webRealtimeServer.handleUpgrade(request, socket, head);
  } else if (pathname === '/ws/dashboard' && dashboardWebSocketServer) {
    dashboardWebSocketServer.handleUpgrade(request, socket, head);
  } else {
    logger.warn('Unknown WebSocket path, destroying socket', { pathname });
    socket.destroy();
  }
});

// Start server
server.listen(PORT, async () => {
  // ED knowledge bank hybrid search: load the local embedding model and embed
  // the bank in the background so no live question waits on it. No-op unless
  // FEATURE_ED_KNOWLEDGE_BANK is on (and ED_KB_SEMANTIC_SEARCH is not false).
  warmEdKnowledgeSemanticIndex(isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK'));
  logger.info(`HF Care Companion API running on http://localhost:${PORT}`);

  // 2026-08-20: heal call rows stranded by the previous process (deploy
  // force-close before the Twilio "completed" callback could land) — they
  // otherwise show "Call in progress" on the dashboard forever. Best-effort.
  // A variable saved with a stray space (or a FEATURE_ typo) is silently ignored;
  // say so once at boot. Names only.
  logSettingNameProblemsAtBoot();
  void import('../../../packages/storage/src/repositories/call-record-repository')
    .then(({ callRecordRepository }) => callRecordRepository.closeStrandedOpenCalls())
    .catch((error) => {
      logger.warn('Stranded call-record sweep failed (non-blocking)', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  logger.info(`Dashboard: http://localhost:${PORT}/dashboard`);
  logger.info(`Webhooks: http://localhost:${PORT}/webhooks/twilio/sms`);
  logger.info(`Voice WebSocket: ws://localhost:${PORT}/ws/voice`);
  if (voiceLabRealtimeServer) logger.info(`Voice Lab WebSocket: ws://localhost:${PORT}/ws/voice-lab`);
  if (webRealtimeServer) logger.info(`Web Client WebSocket: ws://localhost:${PORT}/ws/web-client`);
  logger.info(`Dashboard WebSocket: ws://localhost:${PORT}/ws/dashboard`);

  // Pilot P0-3/P0-9: in study posture, the approved protocol requires call
  // recordings/transcripts to be captured. Refuse to run silently misconfigured.
  if (isPilotMode()) {
    logger.info('FEATURE_PILOT_MODE is ON — study posture active (demo surfaces disabled, deterministic protocols, recordings required)');
    if (process.env.ENABLE_CALL_RECORDING === 'false') {
      logger.error(
        'PILOT MODE MISCONFIGURATION: ENABLE_CALL_RECORDING=false — the approved study configuration requires call recording. Unset it or set it to true.'
      );
    }
  }

  const configuredBaseUrl = process.env.BASE_URL?.trim();
  if (!configuredBaseUrl) {
    logger.info(
      'Twilio local-call note: BASE_URL is unset. Browser/dashboard flows work locally, but real Twilio calls need a public tunnel URL. Use `npm run dev:call` to start the local stack with an automatic tunnel.'
    );
  } else if (/localhost|127\.0\.0\.1/i.test(configuredBaseUrl)) {
    logger.info(
      'Twilio local-call note: BASE_URL points to localhost. Use `npm run dev:call` to start the local stack with an automatic tunnel before testing real phone calls.'
    );
  }

  // Check database connection
  const dbConnected = await testConnection();
  if (!dbConnected) {
    logger.warn('⚠️  Database connection failed!');
    logger.warn('⚠️  The dashboard may not work properly.');
    logger.warn('⚠️  Please ensure:');
    logger.warn('   1. PostgreSQL is running');
    logger.warn('   2. DATABASE_URL is set correctly in .env');
    logger.warn('   3. Database migrations have been run: npm run migrate');
  } else {
    logger.info('✓ Database connection successful');
    // ED pilot program (R1-14): one warning per org with ED patients and no ED
    // roster (their alerts page nobody until one is set). Ids only; non-blocking.
    void import('../../../packages/triage/src/ed-pilot/ed-roster-check')
      .then((m) => m.warnOrgsWithoutEdRoster())
      .catch(() => undefined);
  }

  // Initialize RAG system with local embeddings and pre-computed queries
  // Run in background to avoid blocking health checks during model download
  // The first RAG query will wait if initialization is still in progress
  logger.info('🧠 Starting RAG initialization in background...');
  initializeRAG()
    .then(() => {
      logger.info('✅ RAG system ready with local embeddings');
    })
    .catch((error) => {
      logger.warn('⚠️  RAG initialization failed (will use OpenAI fallback)', {
        error: error instanceof Error ? error.message : String(error),
      });
    });

  // Background schedulers.
  //
  // The cron-driven protocol executor (every-minute safety net + daily
  // deterioration / CTP-confirmation checks) is what actually fires pilot
  // touchpoints on a long-lived host (Railway). It stays OFF by default so the
  // serverless (Vercel) deployment, tests, and local dev don't double-run it —
  // there, Vercel Cron hits /api/cron/* instead. Set ENABLE_BACKGROUND_SCHEDULER=true
  // on the persistent voice host (Railway) to enable in-process scheduling.
  if (process.env.ENABLE_BACKGROUND_SCHEDULER === 'true') {
    // Only one process runs the pass when SCHEDULER_LEASE=true (off = every process, as before).
    startSchedulerLeadership();
    initializeProtocolExecutor();
    scheduleBackground(() => {
      void processDuePatientMemoryV2({ limit: 5, discoverSms: true }).catch((error) => {
        logger.error('Background Patient Memory V2 processing failed', error);
      });
    }, 60_000);
    // Consumer Heather goal engine — same every-minute cadence as the executor
    // (no-op unless FEATURE_CONSUMER_AGENT).
    scheduleBackground(() => {
      const { runConsumerOrchestratorTick } = require('./llm/consumer-orchestrator') as typeof import('./llm/consumer-orchestrator');
      void runConsumerOrchestratorTick({ limit: 5 }).catch((error) => {
        logger.error('Consumer orchestrator tick failed', error);
      });
    }, 60_000);
    // Appointment follow-up loop — same every-minute cadence (no-op unless
    // FEATURE_APPOINTMENT_FOLLOWUP). On a serverless deploy the cron route runs it.
    scheduleBackground(() => {
      const { sweepAppointmentFollowups } = require('../../../packages/triage/src/appointment-followup') as typeof import('../../../packages/triage/src/appointment-followup');
      void sweepAppointmentFollowups().catch((error) => {
        logger.error('Appointment follow-up sweep failed', error);
      });
    }, 60_000);
    // SDOH code bank reasoning pass — same cadence (no-op unless
    // FEATURE_SDOH_CODE_CAPTURE). Runs are claimed queued → running, so the cron
    // route running the same pass never doubles a model call.
    scheduleBackground(() => {
      const { processDueSdohCaptures } = require('../../../packages/triage/src/sdoh-code-capture-runner') as typeof import('../../../packages/triage/src/sdoh-code-capture-runner');
      void processDueSdohCaptures().catch((error) => {
        logger.error('SDOH code capture pass failed', error);
      });
    }, 60_000);
    // Close the loop: EHR discharge polling — same cadence (no-op unless
    // FEATURE_EHR_FHIR). Each connection is claimed by compare-and-set on
    // poll_claimed_at, so the cron route running the same pass never double-polls.
    scheduleBackground(() => {
      const { runEhrPoll } = require('./lib/ehr/poll') as typeof import('./lib/ehr/poll');
      void runEhrPoll({ now: new Date() }).catch((error) => {
        logger.error('EHR poll pass failed', error);
      });
    }, 60_000);
    // Close the loop: the care-loop worker — same cadence (no-op unless
    // FEATURE_CARE_LOOPS). Loops are claimed by CAS on version, so the cron
    // route running the same sweep never doubles a step.
    scheduleBackground(() => {
      const { runCareLoopSweep } = require('./lib/care-loops/worker') as typeof import('./lib/care-loops/worker');
      void runCareLoopSweep({ now: new Date() }).catch((error) => {
        logger.error('Care-loop sweep failed', error);
      });
      const { sendCareLoopReceipts } = require('./lib/care-loops/receipt') as typeof import('./lib/care-loops/receipt');
      void sendCareLoopReceipts({ now: new Date() }).catch((error) => {
        logger.error('Care-loop receipts failed', error);
      });
    }, 60_000);
    // Weekly investigator report — same cadence (no-op unless
    // FEATURE_WEEKLY_INVESTIGATOR_REPORT, and before Monday's send hour, and once
    // the week is done). Runs and deliveries are claimed by compare-and-set, so
    // the cron route running the same pass never builds or e-mails twice. In
    // wcm-pilot this interval is the only scheduler (no /api/cron there).
    scheduleBackground(() => {
      const { runInvestigatorReportPassWithDatabase } = require('./reporting/investigator-report-runtime') as typeof import('./reporting/investigator-report-runtime');
      void runInvestigatorReportPassWithDatabase({ now: new Date() }).catch((error) => {
        logger.error('Weekly investigator report pass failed', error);
      });
    }, 60_000);
    // Enrollment scan sweep, same cadence. Expires scans at 12 hours, resets
    // stale reads, extractions and attaches, and clears any page text left on a
    // closed scan. Runs whether ENROLLMENT_SCAN is on or off (it only clears
    // what the feature stored). Every write is compare-and-set. Never throws.
    scheduleBackground(() => {
      const { runEnrollmentScanSweep } = require('./lib/enrollment-scan/sweep') as typeof import('./lib/enrollment-scan/sweep');
      void runEnrollmentScanSweep().catch((error) => {
        logger.error('Enrollment scan sweep failed', error);
      });
    }, 60_000);
    // Office-call placement sweep (coordinator booking, ED errands, care-loop
    // errands), same cadence; no-op unless FEATURE_COORDINATOR_BOOKING. Until
    // Nov 2026 it only ran from the Vercel cron, so a Railway-only setup never
    // dialed the requests care loops created here. Placement is claimed by
    // compare-and-set, so this and the cron route never dial one request twice.
    // Opt-in (OFFICE_CALL_SWEEP_IN_PROCESS=true) so turning it on is a choice,
    // and never in wcm-pilot until office calls are approved there.
    if (process.env.OFFICE_CALL_SWEEP_IN_PROCESS === 'true') {
      const { isWcmPilotRuntime } = require('./lib/pilot-runtime') as typeof import('./lib/pilot-runtime');
      if (!isWcmPilotRuntime()) {
        scheduleBackground(() => {
          const { runCoordinatorCallSweep } = require('./lib/coordinator-call') as typeof import('./lib/coordinator-call');
          void runCoordinatorCallSweep({ now: new Date() }).catch((error) => {
            logger.error('Office-call placement sweep failed', error);
          });
        }, 60_000);
      }
    }
    // Symptom check sweep, same cadence (FEATURE_SYMPTOM_CHECK; off = no I/O).
    // Heartbeat, text answer timers, stale call checks, unescalated decisions.
    // Compare-and-set claims, so it and the cron route never double-fire.
    scheduleBackground(() => {
      const { runSymptomCheckSweep } = require('./lib/symptom-check/sweep') as typeof import('./lib/symptom-check/sweep');
      void runSymptomCheckSweep().catch((error) => {
        logger.error('Symptom check sweep failed', error);
      });
    }, 60_000);
    // Patient conversation summary, same cadence (FEATURE_PATIENT_SUMMARY; off =
    // no I/O). Expire, draft, send; CAS claims, so it and the cron route never
    // draft or text twice.
    scheduleBackground(() => {
      const { processDuePatientSummaries } = require('./lib/patient-summary/worker') as typeof import('./lib/patient-summary/worker');
      void processDuePatientSummaries().catch((error) => {
        logger.error('Patient summary pass failed', error);
      });
    }, 60_000);
    // Dead-man heartbeat + ops watchdog (Nov 17, 2026): stamp that this
    // scheduler is alive (the Vercel cron's watchdog alerts if it stops), then
    // check from here that the Vercel escalation re-page sweep still runs and
    // OpenAI has credits. Never throws.
    scheduleBackground(() => {
      const { OPS_KEYS, runOpsWatchdog, stampOpsHeartbeat } = require('./lib/ops-watchdog') as typeof import('./lib/ops-watchdog');
      void stampOpsHeartbeat(OPS_KEYS.scheduler).then(() => runOpsWatchdog());
    }, 60_000);
    // The jobs that only Vercel Cron used to run: escalation re-page sweep,
    // campaign interventions, judge at volume, judge agreement. Vercel's crons
    // keep running beside them until they are removed; every one is claimed or
    // leased, so the overlap sends nothing twice.
    startInProcessCronJobs();
    // Stranded call records (a crash before Twilio's "completed" callback). The
    // boot sweep now leaves anything younger than the call cap alone, so a row
    // stranded shortly before a restart is closed here once it is old enough.
    scheduleBackground(() => {
      void import('../../../packages/storage/src/repositories/call-record-repository')
        .then(({ callRecordRepository }) => callRecordRepository.closeStrandedOpenCalls())
        .catch((error) => {
          logger.warn('Stranded call-record sweep failed (non-blocking)', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, 10 * 60_000);
    logger.info('✅ Background protocol executor enabled (in-process cron)');
  } else {
    logger.info('ℹ️ Background schedulers disabled (use /api/cron/* via external scheduler)');
  }
  // Discharge photos — the one extra interval (default 15 s). It runs on every
  // long-lived server with the flag on, whether or not the protocol scheduler
  // is enabled here: packet BUILDS only ever run on a long-lived server (the
  // Vercel cron pass only reads pages), and a patient may be waiting on the
  // phone. With no work it costs one indexed query. Pages and packets are
  // claimed by compare-and-set, so two servers or the cron route running the
  // same pass never read or text twice. Flag off = no interval at all.
  {
    const { isDischargePhotosEnabled, passIntervalMs } = require('../../../packages/triage/src/discharge-photos/eligibility') as typeof import('../../../packages/triage/src/discharge-photos/eligibility');
    if (isDischargePhotosEnabled() && !process.env.VERCEL) {
      scheduleBackground(() => {
        const { processDueDischargePhotoWork } = require('./lib/discharge-photos/worker') as typeof import('./lib/discharge-photos/worker');
        void processDueDischargePhotoWork().catch((error) => {
          logger.error('Discharge photo pass failed', error);
        });
      }, passIntervalMs(), { leaderOnly: false });
      logger.info('Discharge photo pass enabled (in-process interval)', {
        callflowEvent: 'discharge_photos.interval_started',
        intervalMs: passIntervalMs(),
      });
    }
  }
});

// Graceful shutdown
//
// On SIGTERM/SIGINT (Railway deploy, restart, or local Ctrl-C) we DRAIN active
// voice/web calls instead of hard-closing them. Previously we called
// `.close()` immediately, which tore down every live Twilio media stream the
// instant a deploy started — patients on a call experienced Heather abruptly
// hanging up. Now we stop accepting new calls and let in-flight calls finish
// (patient hangs up / farewell completes) up to a grace window, then force
// close anything left so the process can exit before Railway escalates to
// SIGKILL.
//
// The drain window MUST be shorter than the platform's stop grace period or
// the process gets SIGKILL'd mid-drain. Railway's grace period is configurable
// (see railway.json / docs); keep SHUTDOWN_DRAIN_TIMEOUT_MS comfortably below
// it.
// 2026-08-20: 25s could never outlast a real check-in call (3-6 min), so the
// drain became 390 s. That still cut any call longer than six and a half
// minutes when a deploy landed (MED-41).
// 2026-11-22: the drain now lasts as long as the longest call can
// (VOICE_MAX_CALL_SECONDS, 40 minutes, plus a margin), so the old container
// finishes every call it holds while the new one takes everything new. An idle
// deploy still exits at once: the drain ends the moment the last call does.
// railway.json drainingSeconds must cover hardTimeoutMs (a test pins it).
const SHUTDOWN_TIMINGS = resolveShutdownTimings();
const SHUTDOWN_DRAIN_TIMEOUT_MS = SHUTDOWN_TIMINGS.drainTimeoutMs;
// Absolute failsafe: never let shutdown hang forever (e.g. a stuck care-note
// generation in cleanup). Always exit within this bound.
const SHUTDOWN_HARD_TIMEOUT_MS = SHUTDOWN_TIMINGS.hardTimeoutMs;

let shuttingDown = false;

async function gracefulShutdown(signal: string) {
  // Guard against double signals (e.g. SIGTERM then SIGINT).
  if (shuttingDown) {
    logger.warn('Shutdown already in progress, ignoring additional signal', { signal });
    return;
  }
  shuttingDown = true;
  shutdownDrainStarted = true;

  // Stop scheduling first. The new container is already up (Railway overlaps
  // them), so from here it owns the every-minute pass; this one only finishes
  // the calls it holds. Before Nov 2026 both kept scheduling for the whole drain.
  const stoppedLoops = stopBackgroundSchedulers();
  const stoppedCronTasks = await stopProtocolExecutor();
  await stopSchedulerLeadership();
  logger.info('Schedulers stopped for shutdown', { stoppedLoops, stoppedCronTasks });

  const activeVoice =
    (realtimeVoiceServer?.getActiveSessions() ?? 0) + (liveVoiceServer?.getActiveSessions() ?? 0);
  const activeWeb = webRealtimeServer?.getActiveSessions() ?? 0;
  logger.info(`${signal} received, draining before shutdown`, {
    activeVoiceCalls: activeVoice,
    activeWebSessions: activeWeb,
    drainTimeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
  });

  // Failsafe: force-exit if drain/close ever hangs.
  const hardExit = setTimeout(() => {
    logger.error('Shutdown hard timeout reached, forcing exit', undefined, {
      hardTimeoutMs: SHUTDOWN_HARD_TIMEOUT_MS,
    });
    process.exit(1);
  }, SHUTDOWN_HARD_TIMEOUT_MS);
  // Don't let this timer keep the event loop alive on its own.
  hardExit.unref?.();

  try {
    // Dashboards first: with a drain that can last as long as a call, a
    // dashboard left on this container would miss every live event from the
    // new one. Code 1012 makes the browser reconnect, and it lands there.
    if (dashboardWebSocketServer) {
      dashboardWebSocketServer.close(1012, 'Service restart');
    }

    // Stop accepting new HTTP connections/upgrades right away. Existing
    // in-flight calls keep running because their sockets are already open.
    server.close(() => {
      logger.info('HTTP server stopped accepting new connections');
    });

    // Drain live calls concurrently. Each drain stops new connections, waits
    // for active sessions to end, then closes its WS server.
    await Promise.all([
      realtimeVoiceServer?.drain(SHUTDOWN_DRAIN_TIMEOUT_MS) ?? Promise.resolve(),
      liveVoiceServer?.drain(SHUTDOWN_DRAIN_TIMEOUT_MS) ?? Promise.resolve(),
      // Browser sessions are test and demo sessions with no call cap; a forgotten
      // tab must not hold the old container for the whole window.
      webRealtimeServer?.drain(Math.min(SHUTDOWN_DRAIN_TIMEOUT_MS, 390_000)) ?? Promise.resolve(),
    ]);

    // After-call work (care note, summaries, memory, alerts follow-up) is
    // started when a call ends and is not awaited. Exiting the moment the last
    // call ended used to kill it mid-write. Stay up for the rest of the grace
    // window; an idle deploy has no recent call and skips this.
    const graceMs = postCallGraceRemainingMs({
      lastCallEndedAtMs:
        Math.max(
          realtimeVoiceServer?.getLastSessionEndedAtMs() ?? 0,
          liveVoiceServer?.getLastSessionEndedAtMs() ?? 0
        ) || null,
      nowMs: Date.now(),
      graceMs: SHUTDOWN_TIMINGS.postCallGraceMs,
    });
    if (graceMs > 0) {
      logger.info('Waiting for after-call work before exit', { graceMs });
      await new Promise((resolve) => setTimeout(resolve, graceMs));
    }

    await posthog.shutdown();
    logger.info('Graceful shutdown complete');
    clearTimeout(hardExit);
    process.exit(0);
  } catch (error) {
    logger.error('Error during graceful shutdown', error as Error, { signal });
    clearTimeout(hardExit);
    process.exit(1);
  }
}

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

// Export app and server for Railway
export { app, server };
