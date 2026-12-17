/**
 * Our own test office (OFFICE_TEST_LINE_ENABLED=true): the phone tree a
 * MedComm-owned Twilio number answers with, so office-call handling meets real
 * phone audio before any real office. Point the test number's voice webhook at
 *   https://<voice host>/api/test-office/voice?scenario=full
 * (scenarios: packages/triage/src/office-line/test-office.ts). Off = 404.
 * Refused in wcm-pilot. Every request must carry Twilio's signature.
 *
 * Logs one line per node visit (callflowEvent test_office.input) with the keys
 * that arrived, so a test can prove which digits Heather pressed and that no
 * trap (cancel, refill voicemail, date of birth, callback) was taken.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import {
  isTestOfficeScenario,
  testOfficeLogFields,
  testOfficeTwiml,
  type TestOfficeScenario,
} from '../../../../packages/triage/src/office-line/test-office';
import { isWcmPilotRuntime } from '../lib/pilot-runtime';
import { requireOfficeCallTwilioSignature } from '../middleware/office-call-signature';

const logger = createLogger('test-office');
export const TEST_OFFICE_BASE_PATH = '/api/test-office';

export function isTestOfficeLineEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OFFICE_TEST_LINE_ENABLED === 'true' && !isWcmPilotRuntime(env);
}

function onlyWhenEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!isTestOfficeLineEnabled()) {
    res.status(404).end();
    return;
  }
  next();
}

function field(req: Request, name: string): string | undefined {
  const fromBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>)[name] : undefined;
  const value = fromBody ?? req.query[name];
  return typeof value === 'string' ? value : undefined;
}

function options() {
  return {
    basePath: TEST_OFFICE_BASE_PATH,
    receptionistNumber: process.env.OFFICE_TEST_RECEPTIONIST_NUMBER?.trim() || null,
    holdMusicUrl: process.env.OFFICE_TEST_HOLD_MUSIC_URL?.trim() || null,
  };
}

export const testOfficeRoutes = Router();
testOfficeRoutes.use(onlyWhenEnabled, requireOfficeCallTwilioSignature);

testOfficeRoutes.all('/voice', (req: Request, res: Response) => {
  const requested = field(req, 'scenario');
  const scenario: TestOfficeScenario = isTestOfficeScenario(requested) ? requested : 'full';
  logger.info('Test office answered', { callflowEvent: 'test_office.answered', scenario, callSid: field(req, 'CallSid') });
  res.type('text/xml').send(testOfficeTwiml(scenario, 'start', {}, options()));
});

testOfficeRoutes.all('/node/:scenario/:node', (req: Request, res: Response) => {
  const scenario = req.params.scenario;
  if (!isTestOfficeScenario(scenario)) {
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    return;
  }
  const input = {
    digits: field(req, 'Digits') ?? null,
    speech: field(req, 'SpeechResult') ?? null,
    turn: Number(field(req, 'turn') ?? 0) || 0,
  };
  logger.info('Test office input', {
    callflowEvent: 'test_office.input',
    callSid: field(req, 'CallSid'),
    ...testOfficeLogFields(scenario, req.params.node, input),
  });
  res.type('text/xml').send(testOfficeTwiml(scenario, req.params.node, input, options()));
});
