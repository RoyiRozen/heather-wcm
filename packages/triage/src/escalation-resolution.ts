/**
 * resolve_escalation — Heather records that a patient says a previously-raised
 * concern is now sorted.
 *
 * It records a CLAIM and nothing more. The escalation's status is not changed and
 * the care team still sees it as open until a care manager confirms through the
 * normal review flow. Getting "still open" wrong costs a redundant follow-up;
 * getting "closed" wrong means a real problem silently leaves the queue, so the
 * asymmetry decides the design.
 *
 * Scope: practical problems a patient can settle by saying so (adherence,
 * refills, appointments, access barriers) AND urgent-level symptoms the patient
 * reports as better — a grounded follow-up on a symptom flagged on an earlier
 * call. EMERGENCIES are excluded outright: "the chest pain stopped" is not a
 * resolution, it is a symptom change, and it must never take a chest-pain-syncope
 * page off anyone's list. In every case this records a CLAIM only; the care team
 * still confirms before anything actually closes.
 */

import type { ChatCompletionTool } from 'openai/resources/chat/completions';

import { createLogger } from '../../common/src/logger';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';

const logger = createLogger('escalation-resolution');

/**
 * promptTypes a patient's own report can plausibly settle. Everything else —
 * every emergency type, and anything physiological — is refused.
 */
export const PATIENT_RESOLVABLE_PROMPT_TYPES = new Set([
  'medication-non-adherence',
  'medication-dosing-error',
  'rescue-inhaler-overuse',
]);

export function getResolveEscalationTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'resolve_escalation',
      description:
        'Record that the patient says a previously-flagged concern is now better or sorted — either a practical problem (a flagged medication now picked up, dosing corrected) OR an URGENT symptom from the open-concerns context that the patient clearly says has improved or gone away. Only call it when the patient clearly states so, and only with an escalation id you were given in that context. NEVER use it for an emergency / 911-level alert — a symptom change there is not a resolution. This does not close anything: the care team still reviews and confirms.',
      parameters: {
        type: 'object',
        properties: {
          escalationId: {
            type: 'string',
            description:
              'The id of the open escalation the patient is talking about, from the open-concerns context you were given.',
          },
          resolutionNote: {
            type: 'string',
            description:
              'One short sentence in the patient’s own terms describing what they said is now done.',
          },
          patientConfirmed: {
            type: 'boolean',
            description:
              'True only when the patient clearly stated it is sorted. If they were vague or unsure, do not call this tool.',
          },
        },
        required: ['escalationId', 'resolutionNote', 'patientConfirmed'],
      },
    },
  };
}

export interface ResolveEscalationResult {
  status: 'success' | 'error';
  speakToPatient: string;
  message?: string;
}

export async function processResolveEscalationToolCall(
  patientId: string,
  transcriptId: string | undefined,
  functionArgs: string | object
): Promise<ResolveEscalationResult> {
  let args: Record<string, unknown>;
  try {
    args = (typeof functionArgs === 'string' ? JSON.parse(functionArgs) : functionArgs) as Record<
      string,
      unknown
    >;
  } catch {
    return { status: 'error', message: 'unparseable arguments', speakToPatient: '' };
  }

  const escalationId = typeof args.escalationId === 'string' ? args.escalationId.trim() : '';
  const resolutionNote =
    typeof args.resolutionNote === 'string' ? args.resolutionNote.trim() : '';

  if (!escalationId || args.patientConfirmed !== true) {
    return {
      status: 'error',
      message: 'escalationId and an explicit patientConfirmed are required',
      speakToPatient: '',
    };
  }

  const escalation = await escalationRepository.findById(escalationId).catch(() => undefined);
  if (!escalation) {
    return { status: 'error', message: 'escalation not found', speakToPatient: '' };
  }
  // Never let one patient's call touch another patient's escalation, even if the
  // model hands back an id from somewhere unexpected.
  if (escalation.patientId !== patientId) {
    logger.warn('Refused cross-patient escalation resolution', { patientId, escalationId });
    return { status: 'error', message: 'escalation does not belong to this patient', speakToPatient: '' };
  }
  if (escalation.status === 'resolved') {
    return { status: 'success', speakToPatient: 'Thanks — that one is already closed out.' };
  }
  // Resolvable: a practical prompt type (any non-emergency level) OR an urgent
  // symptom the patient reports as better. Emergencies are never resolvable —
  // that hard line is what keeps a chest-pain-syncope page on the list.
  const isResolvable =
    PATIENT_RESOLVABLE_PROMPT_TYPES.has(escalation.promptType) || escalation.level === 'urgent';
  if (escalation.level === 'emergency' || !isResolvable) {
    logger.info('Refused patient-reported resolution for a non-resolvable escalation', {
      escalationId,
      promptType: escalation.promptType,
      level: escalation.level,
    });
    return {
      status: 'error',
      message: 'this escalation type is not patient-resolvable',
      // Heather should still acknowledge warmly; the care team keeps the item.
      speakToPatient: 'Thanks for the update — I will pass that along to your care team.',
    };
  }

  await escalationRepository.recordPatientReportedResolution(escalationId, {
    note: resolutionNote || 'Patient reported this is now sorted.',
    transcriptId: transcriptId ?? null,
  });

  logger.info('Recorded patient-reported escalation resolution (awaiting care-team confirmation)', {
    patientId,
    escalationId,
    promptType: escalation.promptType,
  });

  return {
    status: 'success',
    speakToPatient: 'That is good to hear — I have let your care team know it is sorted.',
  };
}
