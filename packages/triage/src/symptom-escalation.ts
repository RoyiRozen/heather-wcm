/**
 * Symptom Escalation Service
 * Detects symptoms from completed interaction checklists and sends
 * escalation SMS to care manager, PCP, and insurer.
 */

import { createLogger } from '../../common/src/logger';
import { escalationRoutingForLevel, type EscalationLevel } from './escalation-zones';
import { escalationEventRepository } from '../../storage/src/repositories/escalation-event-repository';
import type {
  InteractionChecklist,
  EscalationRules,
  SymptomDetectionRules,
  CompletedChecklistItem,
  Patient,
} from '../../storage/src/schema';

const logger = createLogger('symptom-escalation');

// ─── Types ──────────────────────────────────────────────────────────────────

interface RecipientInfo {
  type: 'care_manager' | 'pcp' | 'insurer';
  name: string | null;
  contact: string | null;
}

interface SymptomDetectionResult {
  triggered: boolean;
  reasons: string[];
  redFlagsFound: string[];
  severityFlags: string[];
  keywordMatches: string[];
}

// ─── Core Detection Logic ───────────────────────────────────────────────────

/**
 * Check completed checklist items against symptom detection rules
 */
export function detectSymptoms(
  checklist: InteractionChecklist,
  rules: SymptomDetectionRules,
  transcriptText?: string,
  /** FEATURE_SYMPTOM_CHECK (dark; absent = today): a keyword a check already decided on this call. */
  skipKeyword?: (keyword: string) => boolean
): SymptomDetectionResult {
  const result: SymptomDetectionResult = {
    triggered: false,
    reasons: [],
    redFlagsFound: [],
    severityFlags: [],
    keywordMatches: [],
  };

  const completedItems = (checklist.completedItems || []) as CompletedChecklistItem[];

  // 1. Check red flag keys — any completed item whose key is in redFlagKeys
  //    and whose value indicates "yes" / true / positive
  for (const item of completedItems) {
    if (rules.redFlagKeys.includes(item.key)) {
      const val = String(item.value ?? '').toLowerCase();
      if (val === 'yes' || val === 'true' || val === '1' || val === 'positive') {
        result.redFlagsFound.push(item.key);
      }
    }
  }

  // 2. Check severity scores (items with numeric value >= threshold)
  for (const item of completedItems) {
    const numVal = Number(item.value);
    if (!isNaN(numVal) && numVal >= rules.severityThreshold) {
      result.severityFlags.push(`${item.key} (severity=${numVal})`);
    }
  }

  // 3. Keyword scan on transcript text
  if (transcriptText && rules.keywords.length > 0) {
    const lowerText = transcriptText.toLowerCase();
    for (const keyword of rules.keywords) {
      if (lowerText.includes(keyword.toLowerCase()) && !skipKeyword?.(keyword)) {
        result.keywordMatches.push(keyword);
      }
    }
  }

  // Determine if triggered
  result.triggered =
    result.redFlagsFound.length > 0 ||
    result.severityFlags.length > 0 ||
    result.keywordMatches.length > 0;

  if (result.redFlagsFound.length > 0) {
    result.reasons.push(`Red flags detected: ${result.redFlagsFound.join(', ')}`);
  }
  if (result.severityFlags.length > 0) {
    result.reasons.push(`High severity: ${result.severityFlags.join(', ')}`);
  }
  if (result.keywordMatches.length > 0) {
    result.reasons.push(`Keyword matches: ${result.keywordMatches.join(', ')}`);
  }

  return result;
}

// ─── Recipient Resolution ───────────────────────────────────────────────────

/**
 * Resolve escalation recipients from patient + care team metadata
 */
export function resolveRecipients(
  patient: Patient,
  _assignedByUserId?: string | null,
  assignedByUser?: { name: string | null; email: string | null } | null
): RecipientInfo[] {
  const recipients: RecipientInfo[] = [];
  const caseCtx = (patient.caseContext as unknown as Record<string, unknown>) || {};

  // 1. Care manager (assigned user)
  recipients.push({
    type: 'care_manager',
    name: assignedByUser?.name || (caseCtx.care_manager_name as string) || null,
    contact: (caseCtx.care_manager_phone as string) || assignedByUser?.email || null,
  });

  // 2. PCP
  recipients.push({
    type: 'pcp',
    name: (caseCtx.pcp_name as string) || null,
    contact: (caseCtx.pcp_phone as string) || null,
  });

  // 3. Insurer
  recipients.push({
    type: 'insurer',
    name: (caseCtx.insurer_name as string) || (caseCtx.insuranceProvider as string) || null,
    contact: (caseCtx.insurer_phone as string) || null,
  });

  return recipients;
}

// ─── Build Escalation Message ───────────────────────────────────────────────

function buildEscalationMessage(
  patient: Patient,
  detection: SymptomDetectionResult,
  _recipientType: string
): string {
  const patientName = [patient.firstName, patient.lastName].filter(Boolean).join(' ') || 'Patient';
  const reasonsSummary = detection.reasons.join('; ');

  return (
    `SYMPTOM ALERT for ${patientName}: ` +
    `During a follow-up call, the following were detected — ${reasonsSummary}. ` +
    `Please review and take appropriate action. ` +
    `(Automated escalation from MedComm Care Companion)`
  );
}

// ─── Main Orchestrator ──────────────────────────────────────────────────────

/**
 * Check symptoms and send escalation SMS if warranted.
 * Called after an interaction checklist is completed/scored.
 *
 * @returns true if escalation was triggered
 */
export async function checkAndEscalateSymptoms(opts: {
  checklist: InteractionChecklist;
  escalationRules: EscalationRules;
  patient: Patient;
  transcriptText?: string;
  assignedByUser?: { id: string; name: string | null; email: string | null } | null;
  sendSMS?: (to: string, body: string) => Promise<{ sid?: string }>;
  /**
   * FEATURE_SYMPTOM_CHECK (dark; absent = today): the keyword scan reads the
   * patient's own turns only, and skips a symptom a check already decided on
   * this call (a floor sign still alerts). Built by the app's
   * symptomCheckChecklistScan.
   */
  symptomCheck?: { patientText: string; skipKeyword: (keyword: string) => boolean };
}): Promise<boolean> {
  const { checklist, escalationRules, patient, assignedByUser, sendSMS } = opts;
  const transcriptText = opts.symptomCheck ? opts.symptomCheck.patientText : opts.transcriptText;

  // Must have symptom detection config
  if (!escalationRules.symptomDetection) {
    return false;
  }

  const detection = detectSymptoms(checklist, escalationRules.symptomDetection, transcriptText, opts.symptomCheck?.skipKeyword);

  if (!detection.triggered) {
    logger.info('No symptom escalation triggered', {
      checklistId: checklist.id,
      patientId: patient.id,
    });
    return false;
  }

  logger.warn('Symptom escalation triggered', {
    checklistId: checklist.id,
    patientId: patient.id,
    reasons: detection.reasons,
  });

  // Resolve recipients
  const recipients = resolveRecipients(patient, assignedByUser?.id, assignedByUser);

  // Send escalation SMS to each recipient
  for (const recipient of recipients) {
    const message = buildEscalationMessage(patient, detection, recipient.type);

    // Create the event record (pending)
    const event = await escalationEventRepository.create({
      interactionChecklistId: checklist.id,
      patientId: patient.id,
      recipientType: recipient.type,
      recipientName: recipient.name,
      recipientContact: recipient.contact,
      message,
      status: recipient.contact ? 'pending' : 'blocked_missing_contact',
    });

    if (!recipient.contact) {
      logger.warn('Escalation blocked — missing contact', {
        eventId: event.id,
        recipientType: recipient.type,
      });
      continue;
    }

    // Attempt SMS send
    if (sendSMS) {
      try {
        // demo-guard: n/a injected sender seam — the demo dial guard is applied
        // where `sendSMS` is built (webhooks.ts); a block throws and is recorded
        // as a 'failed' escalation_event by the catch below.
        const result = await sendSMS(recipient.contact, message);
        await escalationEventRepository.updateStatus(event.id, 'sent', result.sid);
        logger.info('Escalation SMS sent', {
          eventId: event.id,
          recipientType: recipient.type,
          sid: result.sid,
        });
      } catch (error) {
        await escalationEventRepository.updateStatus(event.id, 'failed');
        logger.error('Escalation SMS failed', error, {
          eventId: event.id,
          recipientType: recipient.type,
        });
      }
    } else {
      // No SMS provider — log only (testable in dev)
      logger.info('Escalation SMS queued (no SMS provider)', {
        eventId: event.id,
        recipientType: recipient.type,
        message,
      });
      await escalationEventRepository.updateStatus(event.id, 'sent');
    }
  }

  // Additionally page the on-call clinician — but only for the RED (emergency)
  // zone. Checklist-detected symptoms are urgent/moderate (YELLOW), which are
  // handled by the care-team recipient SMS above plus the dashboard, without an
  // on-call page. The zone gate keeps this consistent with the realtime path.
  const clinicianPageLevel: EscalationLevel =
    detection.redFlagsFound.length > 0 ? 'urgent' : 'moderate';
  if (escalationRoutingForLevel(clinicianPageLevel).pageOnCall) {
    try {
      const patientName = `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || 'Unknown';
      const { notifyEscalationContacts } = await import('./escalation-notify');
      await notifyEscalationContacts({
        patientId: patient.id,
        patientName,
        patientPhone: patient.phone || '',
        level: clinicianPageLevel,
        reason: detection.reasons.join('; '),
        sendSMS,
      });
    } catch (clinicianError) {
      logger.error('Failed to send clinician escalation SMS (non-blocking)', clinicianError);
    }
  } else {
    logger.info('Skipping on-call clinician page for non-RED checklist escalation', {
      patientId: patient.id,
      checklistId: checklist.id,
      level: clinicianPageLevel,
    });
  }

  return true;
}
