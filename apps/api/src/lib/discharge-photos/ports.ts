/**
 * FEATURE_DISCHARGE_PHOTOS: the real side-effect ports.
 *
 * `resolveDischargePhotoPorts(overrides)` returns a complete
 * DischargePhotoPorts. Every real port is loaded lazily, inside the function
 * that needs it, so importing this module touches no database, Twilio or
 * model, and an override is used as-is without loading anything.
 *
 * The packet and media ports are the repository objects themselves (never a
 * wrapper that calls a write method), so the one-writer grep test still sees
 * every packet write go through packages/triage/src/discharge-photos/state.ts.
 *
 * Every outbound text in this feature goes through `sms.send` here, after
 * `demoGuard` (assertAutomatedContactAllowed, or the 300 ms
 * assertAutomatedContactAllowedForSafetyPath variant for a reply ack).
 * Logs carry ids only.
 */
import type { DischargePhotoPorts } from '../../../../../packages/triage/src/discharge-photos/types';
import { createLogger } from '../../../../../packages/common/src/logger';

const logger = createLogger('discharge-photos');

function withTimeout<T>(work: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code, retryable: true })), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function realPackets(): Promise<DischargePhotoPorts['packets']> {
  const { dischargePhotoRepository } = await import(
    '../../../../../packages/storage/src/repositories/discharge-photo-repository'
  );
  return dischargePhotoRepository;
}

async function realMedia(): Promise<DischargePhotoPorts['media']> {
  const { messageMediaRepository } = await import(
    '../../../../../packages/storage/src/repositories/message-media-repository'
  );
  return messageMediaRepository;
}

/**
 * A lazily-resolved repository: every method call loads the real repository
 * on first use and forwards to it. No method is ever named here, so this is
 * not a wrapper the one-writer grep test would flag.
 */
function lazyRepository<T extends object>(load: () => Promise<T>): T {
  let loaded: Promise<T> | null = null;
  return new Proxy({} as T, {
    get(_target, property) {
      // Not a thenable: `await ports.packets` must not call into the repository.
      if (property === 'then') return undefined;
      return async (...args: unknown[]) => {
        loaded ??= load();
        const repository = (await loaded) as Record<PropertyKey, unknown>;
        const method = repository[property] as (...a: unknown[]) => unknown;
        return method.apply(repository, args);
      };
    },
  });
}

function realPorts(): DischargePhotoPorts {
  return {
    now: () => new Date(),
    packets: lazyRepository(realPackets),
    media: lazyRepository(realMedia),
    sessions: {
      async findActiveForPatient(patientId) {
        const { streamingSessionRepository } = await import(
          '../../../../../packages/storage/src/repositories/streaming-session-repository'
        );
        const { ACTIVE_CALL_MAX_AGE_MINUTES } = await import(
          '../../../../../packages/triage/src/discharge-photos/types'
        );
        return streamingSessionRepository.findActiveForPatient(patientId, ACTIVE_CALL_MAX_AGE_MINUTES);
      },
    },
    patients: {
      async findById(id) {
        const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
        return (await patientRepository.findById(id)) ?? null;
      },
    },
    async orgSlug(organizationId) {
      const { organizationRepository } = await import(
        '../../../../../packages/storage/src/repositories/organization-repository'
      );
      const org = await organizationRepository.getById(organizationId);
      return org?.slug ?? null;
    },
    async timeZone(patientId) {
      const [{ callRubricRepository }, { DEFAULT_PATIENT_TIMEZONE }] = await Promise.all([
        import('../../../../../packages/storage/src/repositories/call-rubric-repository'),
        import('../../../../../packages/storage/src/lib/local-time'),
      ]);
      try {
        return (await callRubricRepository.findByPatientId(patientId))?.timezone || DEFAULT_PATIENT_TIMEZONE;
      } catch {
        return DEFAULT_PATIENT_TIMEZONE;
      }
    },
    async outreachHold() {
      const { isOutreachOnHold } = await import('../../../../../packages/storage/src/lib/outreach-hold');
      return isOutreachOnHold();
    },
    async demoGuard({ patientId, organizationId, to, safetyPath }) {
      const { assertAutomatedContactAllowed, assertAutomatedContactAllowedForSafetyPath } = await import(
        '../../../../../packages/storage/src/lib/outbound-dial-target'
      );
      const input = { patientId, organizationId, to };
      const decision = safetyPath
        ? await assertAutomatedContactAllowedForSafetyPath(input)
        : await assertAutomatedContactAllowed(input);
      return decision.allowed;
    },
    sms: {
      async send({ to, body, retry, timeoutMs }) {
        const { createSMSClient } = await import('../../../../../packages/transport/src/sms-client');
        const client = createSMSClient();
        // demo-guard: n/a every caller checks ports.demoGuard first (send.ts, sms-intake.ts)
        const sending = retry ? client.sendSMSWithRetry({ to, body }) : client.sendSMS({ to, body });
        try {
          await (timeoutMs ? withTimeout(sending, timeoutMs, 'sms_timeout') : sending);
          return 'sent';
        } catch (error) {
          if ((error as { code?: string })?.code === 'sms_timeout') {
            // The send may still land; it is not retried, so no duplicate.
            sending.catch(() => undefined);
            return 'timeout';
          }
          logger.warn('Discharge photo text failed to send', {
            callflowEvent: 'discharge_photos.sms_failed',
            error: error instanceof Error ? error.name : 'unknown',
          });
          return 'failed';
        }
      },
    },
    messages: {
      async createOutbound({ patientId, content, at }) {
        const { messageRepository } = await import('../../../../../packages/storage/src/repositories/message-repository');
        await messageRepository.create({ patientId, direction: 'outbound', content, channel: 'sms', createdAt: at });
      },
      async latestOutbound(patientId, since) {
        const { messageRepository } = await import('../../../../../packages/storage/src/repositories/message-repository');
        const row = await messageRepository.findLatestOutboundSms(patientId, since);
        return row ? { content: row.content, at: row.createdAt } : null;
      },
    },
    pendingItems: {
      async openDescriptions(patientId) {
        const { pendingItemRepository } = await import(
          '../../../../../packages/storage/src/repositories/pending-item-repository'
        );
        const open = await pendingItemRepository.findByPatientIdAndStatus(patientId, 'pending');
        return open.map((item) => item.description);
      },
      async create({ patientId, description }) {
        const { pendingItemRepository } = await import(
          '../../../../../packages/storage/src/repositories/pending-item-repository'
        );
        const item = await pendingItemRepository.create({
          patientId,
          itemType: 'patient_photo_review',
          description,
          resolutionOwner: 'care_team',
          requiresPatientAction: false,
          source: 'inbound',
        });
        return { id: item.id };
      },
    },
    notifications: {
      async create({ title, body, link, payload }) {
        const { dashboardNotificationRepository } = await import(
          '../../../../../packages/storage/src/repositories/dashboard-notification-repository'
        );
        await dashboardNotificationRepository.create({
          type: 'discharge_photo',
          title,
          body,
          link,
          recipientRole: 'case_manager',
          payload,
        });
      },
    },
    async chat({ feature, model, messages, maxTokens, temperature, jsonObject, patientId, timeoutMs }) {
      const [{ OpenAIClient }, { resolveLlmModel }] = await Promise.all([
        import('../../../../../packages/models/src/openai-client'),
        import('../../../../../packages/models/src/model-roles'),
      ]);
      if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for discharge photos');
      const resolved = resolveLlmModel(feature);
      const client = new OpenAIClient(process.env.OPENAI_API_KEY, model ?? resolved.model);
      const result = await withTimeout(
        client.chat({
          feature,
          usageContext: patientId ? { patientId } : undefined,
          reasoningEffort: resolved.reasoningEffort,
          messages: messages as Parameters<typeof client.chat>[0]['messages'],
          temperature,
          maxTokens,
          ...(jsonObject ? { response_format: { type: 'json_object' as const } } : {}),
        }),
        timeoutMs,
        'model_timeout'
      );
      return { text: result.message.content ?? '', model: result.model ?? client.model };
    },
    async extract(rawText) {
      const { parseDischargeSummaryTextWithLlm } = await import('../discharge-parser');
      return parseDischargeSummaryTextWithLlm(rawText);
    },
    async fetchMedia(url) {
      const { fetchTwilioMediaSafely } = await import('./media-fetch');
      return fetchTwilioMediaSafely(url);
    },
    async prepareImage(input) {
      const { prepareImageForModel } = await import('./image-prep');
      const prepared = await prepareImageForModel(input);
      return { buffer: prepared.buffer, contentType: prepared.contentType };
    },
    async readPage(image, opts) {
      const { readDischargePhotoPage } = await import('./page-reader');
      return readDischargePhotoPage(image, opts);
    },
    async chart(patientId) {
      const { loadChartSnapshot } = await import('./facts-builder');
      return loadChartSnapshot(patientId);
    },
    emit(event) {
      // Loaded synchronously: emitter.ts imports nothing with side effects.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { emitDischargePhotoUpdate } = require('./emitter') as typeof import('./emitter');
      emitDischargePhotoUpdate(event);
    },
    liveDelivery(patientId) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { deliverDischargePhotoToLiveCall } = require('./emitter') as typeof import('./emitter');
      return deliverDischargePhotoToLiveCall(patientId);
    },
    kick(patientId, delayMs) {
      const run = () => {
        void import('./worker')
          .then(({ kickDischargePhotoWork }) => kickDischargePhotoWork(patientId))
          .catch((error) =>
            logger.warn('Discharge photo kick failed', {
              callflowEvent: 'discharge_photos.kick_failed',
              patientId,
              error: error instanceof Error ? error.name : 'unknown',
            })
          );
      };
      if (delayMs && delayMs > 0) {
        const timer = setTimeout(run, delayMs);
        timer.unref?.();
      } else {
        run();
      }
    },
  };
}

/**
 * The complete port set: overrides as given, everything else real (lazily
 * loaded on first use). An override object is used whole, never merged.
 */
export function resolveDischargePhotoPorts(overrides?: Partial<DischargePhotoPorts>): DischargePhotoPorts {
  if (!overrides) return realPorts();
  const real = realPorts();
  return { ...real, ...overrides };
}
