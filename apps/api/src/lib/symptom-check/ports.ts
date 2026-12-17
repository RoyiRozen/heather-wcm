/**
 * The symptom check's real ports (the runner and the sweep take these; tests
 * inject in-memory ones). Every side effect goes through an existing
 * chokepoint:
 *
 *   - escalations: processEscalationToolCall (returnDetailed), so the page
 *     body, the rosters and WS-F's ED roster and hours rules apply unchanged;
 *   - GREEN: clinicalConcernRepository.recordObservation, awaited for its id
 *     (the writer behind log_symptom_report; startVoiceAsyncSymptomReport is
 *     fire-and-forget and returns none);
 *   - the unresolved text: opt-out and the global outreach hold block it
 *     (program invariant 6; the escalation still happens), the demo-guard hook,
 *     the SMS client with retry, and a messages row for the thread;
 *   - the sweep heartbeat: systemSettings SWEEP_HEARTBEAT_KEY.
 *
 * Re-page (invariant 16): when an episode's row already carries an escalation
 * and a floor sign or RED it did not carry arrives, the runner asks to page
 * again; processEscalationToolCall appends the evidence to the row it dedups
 * against and pages on-call again (appendAndRenotifyEscalation). A higher
 * level than the row's is a new page already (the upgrade path).
 *
 * Nothing here logs the patient's words, phone or the text body.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { assertAutomatedContactAllowed } from '../../../../../packages/storage/src/lib/outbound-dial-target';
import { isOutreachOnHold } from '../../../../../packages/storage/src/lib/outreach-hold';
import { patientAllowsTexts } from '../../../../../packages/triage/src/ed-pilot/safety-texts';
import { clinicalConcernRepository } from '../../../../../packages/storage/src/repositories/clinical-concern-repository';
import { messageRepository } from '../../../../../packages/storage/src/repositories/message-repository';
import { patientRepository } from '../../../../../packages/storage/src/repositories/patient-repository';
import { symptomCheckRepository } from '../../../../../packages/storage/src/repositories/symptom-check-repository';
import { systemSettingsRepository } from '../../../../../packages/storage/src/repositories/system-settings-repository';
import { processEscalationToolCall } from '../../../../../packages/triage/src/escalation-detector';
import { loadSymptomCheckConfig } from '../../../../../packages/triage/src/symptom-check/config';
import type { SymptomCheckPorts } from '../../../../../packages/triage/src/symptom-check/runner';
import type { SymptomCheckStore } from '../../../../../packages/triage/src/symptom-check/store';
import { SWEEP_HEARTBEAT_KEY } from '../../../../../packages/triage/src/symptom-check/types';

const logger = createLogger('symptom-check');

// Compile-time proof that the repository is a SymptomCheckStore.
const checks: SymptomCheckStore = symptomCheckRepository;

const FAMILY_TITLE: Record<string, string> = {
  chest: 'Chest pain check: noted, no alert',
  breathing: 'Breathing check: noted, no alert',
  heart_rhythm: 'Heartbeat check: noted, no alert',
  floor: 'Emergency sign check',
};

export function createSymptomCheckPorts(): SymptomCheckPorts {
  return {
    checks,
    now: () => new Date(),
    config: () => {
      const loaded = loadSymptomCheckConfig();
      return loaded.ok ? loaded.config : null;
    },

    async escalate(request) {
      // A deterministic net: no live turns (the live-evidence gates are for the
      // model's own escalations). ED lane: WS-B's where-to-go records the
      // patient's destination; WS-F's ED roster and hours apply inside.
      const result = await processEscalationToolCall(
        request.patientId,
        request.transcriptId ?? undefined,
        {
          promptType: request.promptType,
          level: request.level,
          reason: request.reason,
          patientMessage: request.patientMessage,
        },
        'Symptom check decided this escalation.',
        {
          returnDetailed: true,
          raisedBy: 'symptom_check',
          ...(request.whereToGo ? { lane: 'ed_discharge' as const, whereToGo: request.whereToGo, usePatientClock: true } : {}),
          // Invariant 16: a floor sign or RED the row did not carry appends and pages again.
          ...(request.repage ? { repage: true } : {}),
        }
      );
      if (request.repage && result.status === 'duplicate_existing' && !result.renotified) {
        logger.warn('Symptom check page was deduplicated (not paged again)', {
          callflowEvent: 'symptom_check.repage_deduplicated',
          patientId: request.patientId,
          escalationId: result.escalationId,
        });
      }
      if (result.status === 'needs_live_evidence' || result.status === 'needs_symptom_check' || !result.escalationId) {
        return { escalationId: null, status: 'failed' };
      }
      if (result.renotified) return { escalationId: result.escalationId, status: 'appended' };
      return { escalationId: result.escalationId, status: result.status === 'created' ? 'created' : 'duplicate_existing' };
    },

    async recordObservation(request) {
      const { observation } = await clinicalConcernRepository.recordObservation({
        patientId: request.patientId,
        canonicalKey: `symptom_check:${request.family}`,
        category: 'symptom',
        title: FAMILY_TITLE[request.family] ?? 'Symptom check: noted, no alert',
        trajectory: 'unchanged',
        severity: 'watch',
        summary: request.summary,
        observedAt: new Date(),
        source: request.channel === 'sms' ? 'sms_extractor' : 'realtime_symptom_report',
        createdBy: 'symptom_check',
        transcriptId: request.transcriptId,
        structuredValue: { rule: request.rule, family: request.family },
      });
      return { id: observation.id };
    },

    async sendText(request) {
      const patient = await patientRepository.findById(request.patientId);
      if (!patient) return { sent: false, reason: 'failed' };
      if (patient.optOutAt) return { sent: false, reason: 'opted_out' };
      if (!patient.phone) return { sent: false, reason: 'no_phone' };
      // WS-F (6.6.3): a patient who asked for no texts gets none (the escalation still happens).
      if (!patientAllowsTexts(patient.caseContext)) return { sent: false, reason: 'no_texts' };
      // Program invariant 6: the global outreach hold wins over this safety text.
      if (await isOutreachOnHold().catch(() => false)) return { sent: false, reason: 'hold' };
      const guard = await assertAutomatedContactAllowed({ patientId: patient.id, organizationId: patient.organizationId, to: patient.phone });
      if (!guard.allowed) {
        return { sent: false, reason: guard.reason === 'patient_outreach_stopped' ? 'outreach_stopped' : 'demo_guard' };
      }
      const body = patient.language === 'es' ? request.body.es : request.body.en;
      const { createSMSClient } = await import('../../../../../packages/transport/src/sms-client');
      try {
        await createSMSClient().sendSMSWithRetry({ to: patient.phone, body });
      } catch {
        return { sent: false, reason: 'failed' };
      }
      await messageRepository
        .create({ patientId: patient.id, direction: 'outbound', content: body, channel: 'sms', createdAt: new Date() })
        .catch(() => logger.warn('Symptom check text not saved to the thread', { callflowEvent: 'symptom_check.text_not_saved', checkId: request.checkId }));
      return { sent: true };
    },

    async placeFor(row) {
      // The where-to-go line for an ED row's unresolved text, in the patient's
      // language (the call or text that opened it is over).
      if (row.lane !== 'ed' || (row.family !== 'chest' && row.family !== 'breathing' && row.family !== 'heart_rhythm')) return null;
      const patient = await patientRepository.findById(row.patientId);
      if (!patient) return null;
      const { edPlaceForPatient } = await import('./place');
      return edPlaceForPatient(patient, row.family, row.openingWords ?? '', { setting: row.setting === 'in_ed' ? 'in_ed' : 'at_home', channel: 'sms' });
    },

    async stampHeartbeat(now) {
      await systemSettingsRepository.set(SWEEP_HEARTBEAT_KEY, now.toISOString());
    },

    log: {
      info: (event, fields) => logger.info('Symptom check', { callflowEvent: event, ...(fields ?? {}) }),
      warn: (event, fields) => logger.warn('Symptom check', { callflowEvent: event, ...(fields ?? {}) }),
      error: (event, fields) => logger.error('Symptom check', undefined, { callflowEvent: event, ...(fields ?? {}) }),
    },
  };
}
