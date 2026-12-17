/**
 * Enrollment scan (ENROLLMENT_SCAN): the real side-effect ports.
 *
 * `resolveEnrollmentScanPorts(overrides)` returns a complete EnrollmentScanPorts.
 * Every real port is loaded lazily, inside the function that needs it, so
 * importing this module touches no database or model, and an override is used
 * as-is without loading anything.
 *
 * `scanStore` is the repository object itself behind a lazy Proxy (no method is
 * named here, so it is never a wrapper the one-writer grep test would flag):
 * every write still goes through packages/triage/src/enrollment-scan/state.ts.
 *
 * `applyToPatient` is the only call site of applyParsedDischargeSummary in this
 * feature, with the same medication-bucket and medication-row rules as
 * POST /api/patient-discharge-summary. Logs carry ids, counts and codes only.
 */
import type {
  EnrollmentScanPorts,
  ScanLogFields,
  ScanStore,
} from '../../../../../packages/triage/src/enrollment-scan/types';
import { createLogger } from '../../../../../packages/common/src/logger';

const logger = createLogger('enrollment-scan');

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

/**
 * A lazily-resolved repository: every method call loads the real repository on
 * first use and forwards to it. No method is ever named here.
 */
function lazyRepository<T extends object>(load: () => Promise<T>): T {
  let loaded: Promise<T> | null = null;
  return new Proxy({} as T, {
    get(_target, property) {
      // Not a thenable: `await ports.scanStore` must not call into the repository.
      if (property === 'then') return undefined;
      return async (...args: unknown[]) => {
        loaded ??= load();
        const target = (await loaded) as Record<PropertyKey, unknown>;
        const member = target[property];
        if (typeof member !== 'function') throw new Error(`enrollment scan store has no method ${String(property)}`);
        return (member as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

async function realScanStore(): Promise<ScanStore> {
  const { enrollmentScanRepository } = await import(
    '../../../../../packages/storage/src/repositories/enrollment-scan-repository'
  );
  return enrollmentScanRepository as unknown as ScanStore;
}

function logWith(level: 'info' | 'warn' | 'error') {
  return (event: string, fields?: ScanLogFields): void => {
    logger[level](`enrollment scan ${event}`, { ...(fields ?? {}), callflowEvent: `enrollment_scan.${event}` });
  };
}

export function resolveEnrollmentScanPorts(overrides: Partial<EnrollmentScanPorts> = {}): EnrollmentScanPorts {
  const ports: EnrollmentScanPorts = {
    scanStore: overrides.scanStore ?? lazyRepository(realScanStore),
    now: overrides.now ?? (() => new Date()),
    chat:
      overrides.chat ??
      (async ({ feature, model, messages, maxTokens, temperature, jsonObject, timeoutMs }) => {
        const [{ OpenAIClient }, { resolveLlmModel }] = await Promise.all([
          import('../../../../../packages/models/src/openai-client'),
          import('../../../../../packages/models/src/model-roles'),
        ]);
        if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for enrollment scans');
        const resolved = resolveLlmModel(feature);
        const client = new OpenAIClient(process.env.OPENAI_API_KEY, model ?? resolved.model);
        const result = await withTimeout(
          client.chat({
            feature,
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
      }),
    prepareImage:
      overrides.prepareImage ??
      (async (input) => {
        const { prepareImageForModel } = await import('../discharge-photos/image-prep');
        const prepared = await prepareImageForModel(input);
        return { buffer: prepared.buffer, contentType: prepared.contentType };
      }),
    readPage:
      overrides.readPage ??
      (async (image) => {
        const { readEnrollmentScanPage } = await import('./page-read');
        return readEnrollmentScanPage(image, ports);
      }),
    parseText:
      overrides.parseText ??
      (async (rawText, warnings) => {
        const { parseEnrollmentScanText } = await import('../discharge-parser');
        return parseEnrollmentScanText(rawText, warnings);
      }),
    buildSuggestions:
      overrides.buildSuggestions ??
      ((parsed) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { buildDischargeAutofillSuggestions } = require('../discharge-parser') as typeof import('../discharge-parser');
        return buildDischargeAutofillSuggestions(parsed, { followUpPhoneBackfill: false, rawNarrativeFallback: false });
      }),
    collectUnparseable:
      overrides.collectUnparseable ??
      ((parsed) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { collectUnparseableMedications } = require('../discharge-parser') as typeof import('../discharge-parser');
        return collectUnparseableMedications(parsed);
      }),
    findMatches:
      overrides.findMatches ??
      (async (parsed, orgIds) => {
        const { findScopedDischargeMatches } = await import('../discharge-matches');
        return findScopedDischargeMatches(parsed, orgIds);
      }),
    findPatient:
      overrides.findPatient ??
      (async (id) => {
        const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
        const patient = await patientRepository.findById(id);
        return patient ? { ...patient, id: patient.id, organizationId: patient.organizationId ?? null } : null;
      }),
    applyToPatient:
      overrides.applyToPatient ??
      (async ({ patientId, parsed, suggestions }) => {
        const [{ patientRepository }, { applyParsedDischargeSummary }, buckets, { isFeatureEnabled }] = await Promise.all([
          import('../../../../../packages/storage/src/repositories/patient-repository'),
          import('../discharge-summary-apply'),
          import('../discharge-upload-buckets'),
          import('../feature-flags'),
        ]);
        const patient = await patientRepository.findById(patientId);
        if (!patient) throw new Error('patient_not_found');
        const edTransitionsEnabled = isFeatureEnabled('FEATURE_ED_TRANSITIONS');
        await applyParsedDischargeSummary({
          patient,
          parsed,
          suggestions,
          medicationBuckets: buckets.dischargeMedicationBucketsToPersist(edTransitionsEnabled),
          syncMedicationRows: buckets.shouldSyncDischargeMedicationRows(edTransitionsEnabled),
        });
      }),
    extractPaperFacts:
      overrides.extractPaperFacts ??
      (async (pageTexts) => {
        const { extractPaperFacts, realPaperFactsChat } = await import('../paper-facts/extract');
        return extractPaperFacts(pageTexts, { chat: realPaperFactsChat });
      }),
    log: overrides.log ?? { info: logWith('info'), warn: logWith('warn'), error: logWith('error') },
  };
  return ports;
}
