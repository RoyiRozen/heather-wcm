/**
 * Consumer Heather connections (Wave 2): Google OAuth (Gmail + Calendar in one
 * grant), Oura personal token, status + disconnect, and the connector waitlist
 * lives in consumer.ts.
 *
 * Two entry points into Google OAuth, same callback:
 *   - onboarding web app: GET /connections/google/auth (JWT) → {url}
 *   - mid-chat: Heather texts a short link GET /connections/google/start?t=…
 *     (a signed, 30-minute, patient-bound token) which 302s to Google.
 * The callback verifies the signed `state`, exchanges the code, encrypts and
 * stores tokens on BOTH google rows (shared grant), texts "✅ connected", and
 * redirects back to the consumer web app.
 */

import { getJwtSecret } from '../../../../packages/common/src/auth';
import type { Request, Response, Router } from 'express';
import jwt from 'jsonwebtoken';
import { createLogger } from '../../../../packages/common/src/logger';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { consumerConnectionRepository, GOOGLE_PROVIDERS } from '../../../../packages/storage/src/repositories/consumer-connection-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { isConsumerPatient } from '../../../../packages/storage/src/lib/consumer-patient';
import { CONSUMER_CONNECTION_PROVIDERS, type ConsumerConnectionProvider } from '../../../../packages/storage/src/db';
import { isSecretBoxConfigured } from '../../../../packages/common/src/secret-box';
import { findConsumerContextForUser } from '../lib/consumer-signup';
import { consumerWebBaseUrl } from './consumer-billing';
import {
  buildGoogleAuthUrl,
  exchangeCodeForTokens,
  getGmailProfile,
  isGoogleConfigured,
  loadGoogleOAuthConfig,
  revokeToken,
  GOOGLE_SCOPES,
} from '../lib/connectors/google-client';
import { validateOuraToken, getOuraDailySummaries, OuraError } from '../lib/connectors/oura-client';
import { getOuraToken, ConnectionUnavailable } from '../lib/connectors/connection-service';
import { handleClinicCallStatus, verifyClinicCallToken } from '../lib/consumer-clinic-call';
import { createOpenAIClient } from '../../../../packages/models/src/openai-client';
import { officeCallRegistry } from '../lib/office-line/registry';
import { officeCallTwiml } from '../lib/office-line/stream-twiml';
import { officePhoneNavMode } from '../../../../packages/triage/src/office-line/settings';

const logger = createLogger('consumer-connections');

const STATE_SECRET = () => getJwtSecret();
const STATE_PURPOSE = 'consumer_google_oauth';
const START_PURPOSE = 'consumer_google_connect_link';

interface OAuthState {
  pid: string;
  purpose: string;
  via: 'web' | 'sms';
}

export function signGoogleState(patientId: string, via: 'web' | 'sms'): string {
  return jwt.sign({ pid: patientId, purpose: STATE_PURPOSE, via } as OAuthState, STATE_SECRET(), {
    expiresIn: '15m',
  });
}

function verifyGoogleState(state: string): OAuthState | null {
  try {
    const decoded = jwt.verify(state, STATE_SECRET()) as OAuthState;
    return decoded?.purpose === STATE_PURPOSE && decoded.pid ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * A short-lived, patient-bound link Heather can text mid-chat when a goal
 * needs email/calendar and nothing is connected. Public GET → 302 to Google.
 */
export function createGoogleConnectLink(patientId: string): string {
  const t = jwt.sign({ pid: patientId, purpose: START_PURPOSE }, STATE_SECRET(), { expiresIn: '30m' });
  const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  return `${base}/api/consumer/connections/google/start?t=${encodeURIComponent(t)}`;
}

/** The web app's connections step (used when we don't want a bare API link). */
export function consumerConnectionsPageUrl(): string {
  return `${consumerWebBaseUrl().replace(/\/$/, '')}/?step=connections`;
}

async function textConnected(patientId: string, body: string): Promise<void> {
  try {
    const patient = await patientRepository.findById(patientId);
    if (!patient?.phone || patient.optOutAt) return;
    // Demo-org dial guard, using this helper's existing silent-return path.
    const { assertAutomatedContactAllowed } = await import(
      '../../../../packages/storage/src/lib/outbound-dial-target'
    );
    const demoGuard = await assertAutomatedContactAllowed({
      patientId,
      organizationId: patient.organizationId,
      to: patient.phone,
    });
    if (!demoGuard.allowed) {
      logger.warn('Connected SMS blocked by the demo dial guard', { patientId, reason: demoGuard.reason });
      return;
    }
    const sms = createSMSClient();
    await sms.sendSMSWithRetry({ to: patient.phone, body });
  } catch (error) {
    logger.warn('Connected SMS not sent', { patientId, error: error instanceof Error ? error.message : String(error) });
  }
}

function redirectToWeb(res: Response, params: Record<string, string>): void {
  const url = new URL(consumerWebBaseUrl());
  url.searchParams.set('step', 'connections');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  res.redirect(302, url.toString());
}

/** Store the Google grant on both google-family rows, scoped by what was granted. */
export async function storeGoogleGrant(
  patientId: string,
  tokens: { accessToken: string; refreshToken: string | null; expiresAt: Date; scopes: string[] },
  externalAccountId: string | null
): Promise<ConsumerConnectionProvider[]> {
  const granted = new Set(tokens.scopes.length ? tokens.scopes : [...GOOGLE_SCOPES]);
  const stored: ConsumerConnectionProvider[] = [];
  const wants: Array<[ConsumerConnectionProvider, string]> = [
    ['gmail', 'https://www.googleapis.com/auth/gmail.readonly'],
    ['google_calendar', 'https://www.googleapis.com/auth/calendar.events'],
  ];
  for (const [provider, scope] of wants) {
    if (!granted.has(scope)) continue;
    await consumerConnectionRepository.upsertConnected({
      patientId,
      provider,
      externalAccountId,
      tokens: { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt },
      scopes: [scope],
      metadata: { grantScopes: [...granted] },
    });
    stored.push(provider);
  }
  return stored;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function clinicCallStreamUrl(): string {
  const raw = process.env.VOICE_WS_URL || (process.env.BASE_URL || 'ws://localhost:3000').replace(/^http/, 'ws') + '/ws/voice';
  return raw.replace(/\/ws\/voice.*$/, '') + '/ws/clinic-call';
}

export function registerConsumerConnectionRoutes(router: Router, opts: { publicOnly: boolean }): void {
  if (opts.publicOnly) {
    /**
     * Twilio fetches this when the CLINIC answers (Wave 5): connect the media
     * stream to the dedicated clinic-call bridge, tagged with the action id.
     * The signed `t` (6h) is the only credential; the bridge re-checks that the
     * action is `executing` with a brief before it says a word.
     */
    router.all('/clinic-call/twiml', (req: Request, res: Response) => {
      const t = typeof req.query.t === 'string' ? req.query.t : typeof req.body?.t === 'string' ? req.body.t : undefined;
      const actionId = verifyClinicCallToken(t);
      if (!actionId) {
        res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
        return;
      }
      if (officePhoneNavMode() === 'on') {
        res.type('text/xml').send(officeCallTwiml({ rail: 'clinic', taskId: actionId }));
        return;
      }
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${escapeXml(clinicCallStreamUrl())}">
      <Parameter name="actionId" value="${escapeXml(actionId)}" />
    </Stream>
  </Connect>
</Response>`;
      res.type('text/xml').send(twiml);
    });

    /** Twilio call-status callback → finalize (transcript extraction) or retry ladder. */
    router.all('/clinic-call/status', async (req: Request, res: Response) => {
      const t = typeof req.query.t === 'string' ? req.query.t : typeof req.body?.t === 'string' ? req.body.t : undefined;
      const actionId = verifyClinicCallToken(t);
      const callStatus = String(req.body?.CallStatus ?? req.query.CallStatus ?? '');
      res.status(204).end();
      if (actionId && typeof req.body?.AnsweredBy === 'string' && typeof req.body?.CallSid === 'string') {
        officeCallRegistry.deliverAmd(req.body.CallSid, req.body.AnsweredBy);
      }
      if (!actionId || !callStatus) return;
      if (officeCallRegistry.isFinalizing(actionId)) return;
      try {
        let openaiClient;
        try {
          openaiClient = createOpenAIClient();
        } catch {
          openaiClient = undefined;
        }
        await handleClinicCallStatus(actionId, callStatus, { openaiClient });
      } catch (error) {
        logger.error('Clinic call status handling failed', error, { actionId, callStatus });
      }
    });

    /** GET /api/consumer/connections/google/start?t= — mid-chat link → 302 Google. */
    router.get('/connections/google/start', (req: Request, res: Response) => {
      const t = typeof req.query.t === 'string' ? req.query.t : '';
      let pid: string | null = null;
      try {
        const decoded = jwt.verify(t, STATE_SECRET()) as { pid?: string; purpose?: string };
        if (decoded?.purpose === START_PURPOSE && decoded.pid) pid = decoded.pid;
      } catch {
        pid = null;
      }
      if (!pid) {
        res.status(400).send('This connect link has expired. Text Heather for a new one.');
        return;
      }
      const config = loadGoogleOAuthConfig();
      if (!config) {
        res.status(503).send('Google connection is not configured yet.');
        return;
      }
      res.redirect(302, buildGoogleAuthUrl(config, signGoogleState(pid, 'sms')));
    });

    /** GET /api/consumer/connections/google/callback?code&state */
    router.get('/connections/google/callback', async (req: Request, res: Response) => {
      const state = typeof req.query.state === 'string' ? verifyGoogleState(req.query.state) : null;
      if (!state) {
        res.status(400).send('Invalid or expired connection request. Please start again.');
        return;
      }
      if (typeof req.query.error === 'string') {
        logger.info('Google OAuth denied by user', { patientId: state.pid, error: req.query.error });
        redirectToWeb(res, { error: 'google_denied' });
        return;
      }
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const config = loadGoogleOAuthConfig();
      if (!code || !config) {
        redirectToWeb(res, { error: 'google_config' });
        return;
      }
      if (!isSecretBoxConfigured()) {
        logger.error('CONNECTOR_TOKEN_ENCRYPTION_KEY missing — refusing to store Google tokens', new Error('no key'));
        redirectToWeb(res, { error: 'server_config' });
        return;
      }
      try {
        const patient = await patientRepository.findById(state.pid);
        if (!patient || !isConsumerPatient(patient)) {
          redirectToWeb(res, { error: 'no_account' });
          return;
        }
        const tokens = await exchangeCodeForTokens(config, code);
        let email: string | null = null;
        try {
          email = (await getGmailProfile(tokens.accessToken)).emailAddress ?? null;
        } catch (error) {
          logger.warn('Gmail profile lookup failed (continuing)', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        const stored = await storeGoogleGrant(patient.id, tokens, email ? maskEmail(email) : null);
        logger.info('Google connection stored', { patientId: patient.id, providers: stored, via: state.via });
        const what =
          stored.length === 2 ? 'email and calendar' : stored[0] === 'gmail' ? 'email' : 'calendar';
        await textConnected(
          patient.id,
          `✅ Your ${what} ${stored.length === 2 ? 'are' : 'is'} connected. I can now look things up when you ask — I never send anything without checking with you first.`
        );
        redirectToWeb(res, { connected: 'google' });
      } catch (error) {
        logger.error('Google OAuth callback failed', error, { patientId: state.pid });
        redirectToWeb(res, { error: 'google_exchange' });
      }
    });
    return;
  }

  // ---- authenticated ------------------------------------------------------

  /** GET /api/consumer/connections */
  router.get('/connections', async (req: Request, res: Response) => {
    try {
      const ctx = await findConsumerContextForUser(req.user!.id);
      if (!ctx) {
        res.status(404).json({ error: 'No consumer account for this sign-in' });
        return;
      }
      const connections = await consumerConnectionRepository.listSummariesByPatient(ctx.patient.id);
      res.json({
        connections,
        available: {
          google: isGoogleConfigured(),
          oura: true,
          providers: CONSUMER_CONNECTION_PROVIDERS,
        },
      });
    } catch (error) {
      logger.error('List connections failed', error);
      res.status(500).json({ error: 'Could not load connections' });
    }
  });

  /** GET /api/consumer/connections/google/auth → {url} */
  router.get('/connections/google/auth', async (req: Request, res: Response) => {
    try {
      const ctx = await findConsumerContextForUser(req.user!.id);
      if (!ctx) {
        res.status(404).json({ error: 'No consumer account for this sign-in' });
        return;
      }
      const config = loadGoogleOAuthConfig();
      if (!config) {
        res.status(503).json({ error: 'Google connection is not configured yet' });
        return;
      }
      if (!isSecretBoxConfigured()) {
        res.status(503).json({ error: 'Connections are not configured on this server yet' });
        return;
      }
      res.json({ url: buildGoogleAuthUrl(config, signGoogleState(ctx.patient.id, 'web')) });
    } catch (error) {
      logger.error('Google auth URL failed', error);
      res.status(500).json({ error: 'Could not start the Google connection' });
    }
  });

  /** POST /api/consumer/connections/oura {token} */
  router.post('/connections/oura', async (req: Request, res: Response) => {
    try {
      const ctx = await findConsumerContextForUser(req.user!.id);
      if (!ctx) {
        res.status(404).json({ error: 'No consumer account for this sign-in' });
        return;
      }
      const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      if (!token || token.length < 16 || token.length > 200) {
        res.status(400).json({ error: 'Paste the personal access token from cloud.ouraring.com' });
        return;
      }
      if (!isSecretBoxConfigured()) {
        res.status(503).json({ error: 'Connections are not configured on this server yet' });
        return;
      }
      let info: { id?: string; email?: string } = {};
      try {
        info = await validateOuraToken(token);
      } catch (error) {
        if (error instanceof OuraError && (error.status === 401 || error.status === 403)) {
          res.status(400).json({ error: 'Oura did not accept that token — copy it again from cloud.ouraring.com' });
          return;
        }
        throw error;
      }
      const row = await consumerConnectionRepository.upsertConnected({
        patientId: ctx.patient.id,
        provider: 'oura',
        externalAccountId: info.email ? maskEmail(info.email) : info.id ?? null,
        tokens: { accessToken: token },
        scopes: ['personal', 'daily'],
      });
      const { summarizeConnection } = await import('../../../../packages/storage/src/repositories/consumer-connection-repository');
      res.status(201).json({ connection: summarizeConnection(row) });
    } catch (error) {
      logger.error('Oura connect failed', error);
      res.status(500).json({ error: 'Could not connect Oura right now' });
    }
  });

  /** GET /api/consumer/connections/oura/summary — last 7 days readiness/sleep. */
  router.get('/connections/oura/summary', async (req: Request, res: Response) => {
    try {
      const ctx = await findConsumerContextForUser(req.user!.id);
      if (!ctx) {
        res.status(404).json({ error: 'No consumer account for this sign-in' });
        return;
      }
      const token = await getOuraToken(ctx.patient.id);
      const days = await getOuraDailySummaries(token, { days: 7 });
      res.json({ days });
    } catch (error) {
      if (error instanceof ConnectionUnavailable) {
        res.status(409).json({ error: 'Oura is not connected', reason: error.reason });
        return;
      }
      logger.error('Oura summary failed', error);
      res.status(500).json({ error: 'Could not read Oura data right now' });
    }
  });

  /** DELETE /api/consumer/connections/:provider */
  router.delete('/connections/:provider', async (req: Request, res: Response) => {
    try {
      const ctx = await findConsumerContextForUser(req.user!.id);
      if (!ctx) {
        res.status(404).json({ error: 'No consumer account for this sign-in' });
        return;
      }
      const provider = String(req.params.provider) as ConsumerConnectionProvider;
      if (!CONSUMER_CONNECTION_PROVIDERS.includes(provider)) {
        res.status(400).json({ error: 'Unknown connector' });
        return;
      }
      // Google: revoke the grant at Google (best effort) and drop both rows.
      if (GOOGLE_PROVIDERS.includes(provider)) {
        const tokens = await consumerConnectionRepository.getTokens(ctx.patient.id, provider).catch(() => null);
        if (tokens?.refreshToken) await revokeToken(tokens.refreshToken);
        else if (tokens?.accessToken) await revokeToken(tokens.accessToken);
        for (const p of GOOGLE_PROVIDERS) await consumerConnectionRepository.revoke(ctx.patient.id, p);
      } else {
        await consumerConnectionRepository.revoke(ctx.patient.id, provider);
      }
      res.json({ ok: true });
    } catch (error) {
      logger.error('Disconnect failed', error);
      res.status(500).json({ error: 'Could not disconnect right now' });
    }
  });
}

/** r…@gmail.com — enough for "connected as", not the whole address. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return email;
  return `${local.slice(0, 1)}…@${domain}`;
}
