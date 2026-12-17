/**
 * Tester workflow: the real side-effect dependencies (repositories and the
 * shared chart write). The dial itself is passed in, so everything here can
 * run against a database without a phone line (the integration test does).
 */
import { clinicalStudioRepository } from '../../../../../packages/storage/src/repositories/clinical-studio-repository';
import { devPatientTestingRepository } from '../../../../../packages/storage/src/repositories/dev-patient-testing-repository';
import { hfPatientProfileRepository } from '../../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { organizationRepository } from '../../../../../packages/storage/src/repositories/organization-repository';
import { patientCallSummaryRepository } from '../../../../../packages/storage/src/repositories/patient-call-summary-repository';
import { patientProtocolRepository } from '../../../../../packages/storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../../../../packages/storage/src/repositories/patient-repository';
import { protocolTemplateRepository } from '../../../../../packages/storage/src/repositories/protocol-template-repository';
import { streamingSessionRepository } from '../../../../../packages/storage/src/repositories/streaming-session-repository';
import { testerRepository } from '../../../../../packages/storage/src/repositories/tester-repository';
import { transcriptRepository } from '../../../../../packages/storage/src/repositories/transcript-repository';
import { classifyLine } from '../../../../../packages/triage/src/office-line/cues';
import { loadStudioProfile, resolveStudioGitSha } from '../clinical-studio-call';
import { syncDischargeMedicationsForPatient } from '../discharge-medication-sync';
import { isFeatureEnabled } from '../feature-flags';
import type { TesterCallDeps } from './call';
import { realTesterHeadsUpPorts, sendTesterHeadsUp } from './heads-up';
import type { TesterPatientDeps } from './patient';
import type { TesterStore } from './store';

/** The repository is the store: state.ts is the only caller of its write methods. */
export const realTesterStore: TesterStore = testerRepository;

export function realTesterPatientDeps(): TesterPatientDeps {
  return {
    findOrgBySlug: (slug) => organizationRepository.findBySlug(slug),
    createOrg: async (name, slug) => {
      const org = await organizationRepository.create({ type: 'other', name });
      await organizationRepository.updateOrganization(org.id, { slug });
      return org;
    },
    createPatient: (data) => patientRepository.create(data),
    findPatientById: async (id) => (await patientRepository.findById(id)) ?? null,
    syncDischargeMedications: (patientId) => syncDischargeMedicationsForPatient(patientId),
    // The same chart write, with the same bucket rules, as the enrollment scan
    // and POST /api/patient-discharge-summary.
    applyDischargeParse: async ({ patient, parsed, suggestions }) => {
      const [{ applyParsedDischargeSummary }, buckets] = await Promise.all([
        import('../discharge-summary-apply'),
        import('../discharge-upload-buckets'),
      ]);
      const edTransitionsEnabled = isFeatureEnabled('FEATURE_ED_TRANSITIONS');
      await applyParsedDischargeSummary({
        patient,
        parsed,
        suggestions,
        medicationBuckets: buckets.dischargeMedicationBucketsToPersist(edTransitionsEnabled),
        syncMedicationRows: buckets.shouldSyncDischargeMedicationRows(edTransitionsEnabled),
      });
    },
    gatherPaperMedicines: (parsed, patient) => {
      void import('../paper-facts/extract')
        .then((step) => step.gatherPaperFactsMedicines(parsed, patient))
        .catch(() => undefined);
    },
    loadHfProfileRow: (profileId) => loadStudioProfile(profileId),
    upsertHfProfile: (patientId, data) => hfPatientProfileRepository.upsertForPatient(patientId, data),
    findTemplateByPresetKey: async (presetKey) => (await protocolTemplateRepository.findByPresetKey(presetKey)) ?? null,
    findTemplateWithTouchpoints: (templateId) => protocolTemplateRepository.findWithTouchpoints(templateId),
    createPatientProtocol: (data) => patientProtocolRepository.create(data),
    scheduleTemplateTouchpoints: (protocolId, startDate, template, touchpoints) =>
      patientProtocolRepository.scheduleTemplateTouchpoints(protocolId, startDate, template, touchpoints),
    listScheduledTouchpoints: (protocolId) => patientProtocolRepository.findScheduledTouchpoints(protocolId),
    cancelTouchpointIfPending: (touchpointId) => patientProtocolRepository.cancelTouchpointIfPending(touchpointId),
    parkTouchpoint: (touchpointId) => testerRepository.parkTouchpoint(touchpointId),
  };
}

export function realTesterCallDeps(launchCall: TesterCallDeps['launchCall']): TesterCallDeps {
  return {
    store: realTesterStore,
    listScheduledTouchpoints: (protocolId) => patientProtocolRepository.findScheduledTouchpoints(protocolId),
    parkTouchpoint: (touchpointId) => testerRepository.parkTouchpoint(touchpointId),
    stageTouchpoint: (touchpointId, now) => testerRepository.stageTouchpoint(touchpointId, now),
    completeTouchpoint: (touchpointId, result) => patientProtocolRepository.markTouchpointExecuted(touchpointId, result),
    setSimulatedNow: (patientId, simulatedNow) => devPatientTestingRepository.setTimeOverride(patientId, simulatedNow, null),
    callNoteExists: async (transcriptId) => Boolean(await patientCallSummaryRepository.findBySourceTranscriptId(transcriptId)),
    findStreamingSession: async (id) => (await streamingSessionRepository.findById(id)) ?? null,
    launchCall,
    gitSha: () => resolveStudioGitSha(),
    rubricVersion: async () => (await clinicalStudioRepository.getActiveRubric())?.version ?? 0,
    hangUp: async (callSid) => {
      const { createVoiceClient } = await import('../../../../../packages/transport/src/voice-client');
      await createVoiceClient().endCall(callSid);
    },
    transcriptIsVoicemail: async (transcriptId) => {
      const transcript = await transcriptRepository.findById(transcriptId);
      return transcriptLooksLikeVoicemail(transcript?.messages);
    },
    findCallbackSession: (patientId, since) => testerRepository.findInboundSessionSince(patientId, since),
    sendHeadsUp: (input) => sendTesterHeadsUp(input, realTesterHeadsUpPorts()),
  };
}

/**
 * Dec 1, 2026: a call whose other end only ever played a voicemail greeting
 * ("can't take your call ... record your message after the tone"). The first
 * words heard from the phone are a greeting and there are at most three turns
 * from that end (Jessica's: the greeting and "1,000." from the beep menu).
 */
export function transcriptLooksLikeVoicemail(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  const fromPhone = messages
    .filter((m): m is { role: string; content: unknown } => Boolean(m) && typeof m === 'object' && (m as { role?: unknown }).role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .filter((text) => text.trim());
  if (fromPhone.length === 0 || fromPhone.length > 3) return false;
  const cues = classifyLine(fromPhone[0]);
  return cues.voicemail.length > 0 || cues.voicemailFull;
}
