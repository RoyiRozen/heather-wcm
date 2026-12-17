/**
 * Interaction Checklist Repository
 * Database operations for per-interaction vertical completion tracking
 */

import { eq, desc, and, inArray, lt, isNotNull } from 'drizzle-orm';
import {
  db,
  interactionChecklists,
  escalations,
  transcripts,
  callRecords,
  streamingSessions,
  type InteractionChecklist,
  type NewInteractionChecklist,
  type ChecklistItemDefinition,
  type CompletedChecklistItem,
  type ScoreExplanation,
  type MissingChecklistItem,
  type InteractionOutcome,
  type InteractionSeverity,
} from '../db';
import { patientProtocolRepository } from './patient-protocol-repository';
import { createLogger } from '../../../common/src/logger';
import {
  computeScorecard,
  detectRedFlagsFromChecklist,
  detectRedFlagsInMessages,
  type InteractionScorecard,
  type ScoringContext,
} from '../../../triage/src/interaction-scorer';

const logger = createLogger('interaction-checklist-repository');

const ESCALATION_LEVEL_RANK = { moderate: 1, urgent: 2, emergency: 3 } as const;

/** The highest-level escalation raised on a call (the one the scorecard grades). */
export function mostSevereEscalation<T extends { level: keyof typeof ESCALATION_LEVEL_RANK }>(
  raised: T[]
): T | undefined {
  return raised.reduce<T | undefined>(
    (worst, next) =>
      !worst || ESCALATION_LEVEL_RANK[next.level] > ESCALATION_LEVEL_RANK[worst.level] ? next : worst,
    undefined
  );
}

// Standard checklist item definitions for HF protocols
export const STANDARD_CHECKLIST_ITEMS: Record<string, ChecklistItemDefinition> = {
  weight_check: {
    key: 'weight_check',
    label: 'Daily weight collected',
    required: true,
  },
  symptom_review: {
    key: 'symptom_review',
    label: 'Symptoms reviewed',
    required: true,
  },
  med_adherence: {
    key: 'med_adherence',
    label: 'Medication adherence confirmed',
    required: true,
  },
  visit_confirmed: {
    key: 'visit_confirmed',
    label: 'Follow-up visit confirmed',
    required: true,
  },
  education_delivered: {
    key: 'education_delivered',
    label: 'Education provided',
    required: false,
  },
  escalation_check: {
    key: 'escalation_check',
    label: 'Escalation assessed',
    required: false,
  },
  caregiver_informed: {
    key: 'caregiver_informed',
    label: 'Caregiver notified',
    required: false,
  },

  // ============================================================================
  // LAB PROTOCOL CHECKLIST ITEMS
  // ============================================================================

  // Pre-lab outreach items
  lab_order_notified: {
    key: 'lab_order_notified',
    label: 'Patient notified of lab order',
    required: true,
  },
  lab_due_date_confirmed: {
    key: 'lab_due_date_confirmed',
    label: 'Lab due date confirmed',
    required: true,
  },
  lab_location_confirmed: {
    key: 'lab_location_confirmed',
    label: 'Lab location confirmed',
    required: true,
  },
  barrier_assessed: {
    key: 'barrier_assessed',
    label: 'Barriers assessed (transportation, fasting)',
    required: false,
  },
  lab_completed_confirmed: {
    key: 'lab_completed_confirmed',
    label: 'Lab completion confirmed',
    required: false,
  },

  // Post-result items
  results_received: {
    key: 'results_received',
    label: 'Results received by patient',
    required: true,
  },
  results_explained: {
    key: 'results_explained',
    label: 'Results explained to patient',
    required: true,
  },
  understanding_confirmed: {
    key: 'understanding_confirmed',
    label: 'Patient understanding confirmed (teach-back)',
    required: true,
  },
  follow_up_plan_confirmed: {
    key: 'follow_up_plan_confirmed',
    label: 'Follow-up plan confirmed',
    required: true,
  },

  // Communication items
  scam_awareness_delivered: {
    key: 'scam_awareness_delivered',
    label: 'Scam awareness message delivered',
    required: false,
  },
  caregiver_notified: {
    key: 'caregiver_notified',
    label: 'Caregiver notified (if applicable)',
    required: false,
  },

  // ============================================================================
  // VISIT CONFIRMATION PROTOCOL CHECKLIST ITEMS
  // ============================================================================

  visit_confirmation_status_recorded: {
    key: 'visit_confirmation_status_recorded',
    label: 'Visit confirmation status recorded (confirmed/cancelled/rescheduled/no_contact)',
    required: true,
  },
  visit_reschedule_preferences_captured: {
    key: 'visit_reschedule_preferences_captured',
    label: 'Reschedule preferences captured (if rescheduling)',
    required: false,
  },
  new_info_captured: {
    key: 'new_info_captured',
    label: 'New info captured for care team (symptoms, falls, ED visits, etc.)',
    required: false,
  },
  care_team_summary_sent: {
    key: 'care_team_summary_sent',
    label: 'Structured summary sent to care team',
    required: true,
  },

  // ============================================================================
  // LAB NOTIFICATION ADDITIONAL ITEMS
  // ============================================================================

  lab_vendor_contact_shared: {
    key: 'lab_vendor_contact_shared',
    label: 'Lab vendor contact information shared',
    required: false,
  },
  lab_preference_captured: {
    key: 'lab_preference_captured',
    label: 'Patient lab preference captured (home draw vs site)',
    required: false,
  },

  // ============================================================================
  // OPTIONAL EDUCATION ITEM
  // ============================================================================

  education_teachback_delivered: {
    key: 'education_teachback_delivered',
    label: 'Educational conversation delivered with teach-back (condition-specific)',
    required: false,
  },
};

// Map tool calls to checklist item keys
export const TOOL_TO_CHECKLIST_MAP: Record<string, string> = {
  log_daily_weight: 'weight_check',
  log_medication_adherence: 'med_adherence',
  create_escalation: 'escalation_check',
  escalate_to_care_team: 'escalation_check',

  // Lab protocol tool mappings
  notify_lab_order: 'lab_order_notified',
  confirm_lab_location: 'lab_location_confirmed',
  confirm_lab_date: 'lab_due_date_confirmed',
  assess_barriers: 'barrier_assessed',
  confirm_lab_completed: 'lab_completed_confirmed',
  explain_lab_results: 'results_explained',
  confirm_understanding: 'understanding_confirmed',
  confirm_follow_up_plan: 'follow_up_plan_confirmed',
  deliver_scam_awareness: 'scam_awareness_delivered',
  notify_caregiver: 'caregiver_notified',

  // Visit confirmation + lab notification tools
  send_care_team_summary: 'care_team_summary_sent',

  // TODO: Additional tools to implement
  // record_visit_confirmation_status: 'visit_confirmation_status_recorded',
  // capture_reschedule_preferences: 'visit_reschedule_preferences_captured',
  // capture_new_info_for_team: 'new_info_captured',
  // share_lab_vendor_contact: 'lab_vendor_contact_shared',
  // capture_lab_preference: 'lab_preference_captured',
  // deliver_education_with_teachback: 'education_teachback_delivered',
};

export class InteractionChecklistRepository {
  /**
   * Create a new interaction checklist
   */
  async create(data: NewInteractionChecklist): Promise<InteractionChecklist> {
    logger.info('Creating interaction checklist', {
      patientId: data.patientId,
      patientProtocolId: data.patientProtocolId,
    });
    const result = await db.insert(interactionChecklists).values(data).returning();
    return result[0];
  }

  /**
   * Find checklist by ID
   */
  async findById(id: string): Promise<InteractionChecklist | undefined> {
    const result = await db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.id, id))
      .limit(1);
    return result[0];
  }

  /**
   * Find checklist by transcript ID
   */
  async findByTranscriptId(transcriptId: string): Promise<InteractionChecklist | undefined> {
    const result = await db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.transcriptId, transcriptId))
      .limit(1);
    return result[0];
  }

  /**
   * Find checklist by call record ID
   */
  async findByCallRecordId(callRecordId: string): Promise<InteractionChecklist | undefined> {
    const result = await db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.callRecordId, callRecordId))
      .limit(1);
    return result[0];
  }

  /**
   * Find checklists for a patient
   */
  async findByPatientId(patientId: string): Promise<InteractionChecklist[]> {
    return db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.patientId, patientId))
      .orderBy(desc(interactionChecklists.startedAt));
  }

  /**
   * Find checklists for a patient protocol
   */
  async findByPatientProtocolId(patientProtocolId: string): Promise<InteractionChecklist[]> {
    return db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.patientProtocolId, patientProtocolId))
      .orderBy(desc(interactionChecklists.startedAt));
  }

  /**
   * Update checklist
   */
  async update(id: string, data: Partial<NewInteractionChecklist>): Promise<InteractionChecklist> {
    const result = await db
      .update(interactionChecklists)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(interactionChecklists.id, id))
      .returning();
    return result[0];
  }

  /**
   * Mark a checklist item as complete
   */
  async markItemComplete(
    checklistId: string,
    itemKey: string,
    value?: unknown,
    source: 'tool_call' | 'transcript_analysis' | 'manual' = 'tool_call'
  ): Promise<InteractionChecklist> {
    const checklist = await this.findById(checklistId);
    if (!checklist) {
      throw new Error(`Checklist not found: ${checklistId}`);
    }

    const completedItems = (checklist.completedItems as CompletedChecklistItem[]) || [];

    // Check if already completed
    if (completedItems.some(item => item.key === itemKey)) {
      logger.info('Checklist item already completed', { checklistId, itemKey });
      return checklist;
    }

    const newItem: CompletedChecklistItem = {
      key: itemKey,
      completedAt: new Date().toISOString(),
      value,
      source,
    };

    const updatedItems = [...completedItems, newItem];

    logger.info('Marking checklist item complete', {
      checklistId,
      itemKey,
      source,
      totalCompleted: updatedItems.length
    });

    // Calculate completion rate
    const expectedItems = (checklist.expectedItems as ChecklistItemDefinition[]) || [];
    const requiredItems = expectedItems.filter(item => item.required);
    const completedRequiredCount = updatedItems.filter(
      completed => requiredItems.some(req => req.key === completed.key)
    ).length;
    const completionRate = requiredItems.length > 0
      ? (completedRequiredCount / requiredItems.length) * 100
      : 100;

    return this.update(checklistId, {
      completedItems: updatedItems as unknown as Record<string, unknown>,
      completionRate: completionRate.toFixed(2),
      completedAt: completionRate >= 100 ? new Date() : undefined,
    });
  }

  /**
   * Recalculate completion rate for a checklist
   */
  async recalculateCompletionRate(checklistId: string): Promise<InteractionChecklist> {
    const checklist = await this.findById(checklistId);
    if (!checklist) {
      throw new Error(`Checklist not found: ${checklistId}`);
    }

    const expectedItems = (checklist.expectedItems as ChecklistItemDefinition[]) || [];
    const completedItems = (checklist.completedItems as CompletedChecklistItem[]) || [];

    const requiredItems = expectedItems.filter(item => item.required);
    const completedRequiredCount = completedItems.filter(
      completed => requiredItems.some(req => req.key === completed.key)
    ).length;

    const completionRate = requiredItems.length > 0
      ? (completedRequiredCount / requiredItems.length) * 100
      : 100;

    return this.update(checklistId, {
      completionRate: completionRate.toFixed(2),
      completedAt: completionRate >= 100 ? new Date() : undefined,
    });
  }

  /**
   * Get aggregate completion stats for a patient
   */
  async getPatientCompletionStats(patientId: string): Promise<{
    totalInteractions: number;
    averageCompletionRate: number;
    fullyCompletedCount: number;
  }> {
    const checklists = await this.findByPatientId(patientId);

    const totalInteractions = checklists.length;
    if (totalInteractions === 0) {
      return { totalInteractions: 0, averageCompletionRate: 0, fullyCompletedCount: 0 };
    }

    const completionRates = checklists.map(c => parseFloat(c.completionRate || '0'));
    const averageCompletionRate = completionRates.reduce((a, b) => a + b, 0) / totalInteractions;
    const fullyCompletedCount = checklists.filter(c => c.completedAt !== null).length;

    return { totalInteractions, averageCompletionRate, fullyCompletedCount };
  }

  /**
   * Create a checklist from touchpoint definition
   */
  async createFromTouchpoint(
    patientId: string,
    patientProtocolId: string,
    scheduledTouchpointId: string,
    checklistItemKeys: string[]
  ): Promise<InteractionChecklist> {
    const expectedItems = checklistItemKeys
      .filter(key => STANDARD_CHECKLIST_ITEMS[key])
      .map(key => STANDARD_CHECKLIST_ITEMS[key]);

    return this.create({
      patientId,
      patientProtocolId,
      scheduledTouchpointId,
      expectedItems: expectedItems as unknown as Record<string, unknown>,
      completedItems: [],
      startedAt: new Date(),
    });
  }

  /**
   * Map a tool call to checklist item update
   * Returns the item key if the tool should update a checklist item
   */
  mapToolToChecklistItem(
    toolName: string,
    _toolArgs?: Record<string, unknown>
  ): string | null {
    const mappedKey = TOOL_TO_CHECKLIST_MAP[toolName];

    if (!mappedKey) return null;

    return mappedKey;
  }

  // =============================================================================
  // SCORING METHODS
  // =============================================================================

  /**
   * Compute and save scorecard for an interaction
   * Fetches related escalation and transcript data to determine red flags
   */
  async computeAndSaveScorecard(checklistId: string): Promise<InteractionScorecard> {
    const checklist = await this.findById(checklistId);
    if (!checklist) {
      throw new Error(`Checklist not found: ${checklistId}`);
    }

    // Determine if escalation was triggered
    let escalationTriggered = false;
    let escalationLevel: 'moderate' | 'urgent' | 'emergency' | undefined;
    let linkedEscalationId: string | undefined;

    // Realtime calls never write the transcript onto the checklist (only the
    // legacy gather flow does), and nothing links the escalation, so every
    // call scored "no escalation". Oct 15 (session 1cb7d67e): Heather paged an
    // urgent infection alert and the call scored green, 100, "No escalation
    // needed and none triggered".
    const transcriptId = await this.findCallTranscriptId(checklist);

    if (checklist.escalationId) {
      escalationTriggered = true;
      // Fetch escalation to get level
      const escalationResult = await db
        .select()
        .from(escalations)
        .where(eq(escalations.id, checklist.escalationId))
        .limit(1);
      if (escalationResult[0]) {
        escalationLevel = escalationResult[0].level;
      }
    } else if (transcriptId) {
      const raised = mostSevereEscalation(await this.findEscalationsForTranscript(transcriptId));
      if (raised) {
        escalationTriggered = true;
        escalationLevel = raised.level;
        linkedEscalationId = raised.id;
      }
    }

    // Determine if red flags were present
    let redFlagsDetected = false;

    // Check checklist data for red flags
    const completedItems = (checklist.completedItems as CompletedChecklistItem[]) || [];
    redFlagsDetected = detectRedFlagsFromChecklist(completedItems);

    // If we have a transcript, also check messages for red flags
    if (!redFlagsDetected && transcriptId) {
      const messages = await this.findTranscriptMessages(transcriptId);
      redFlagsDetected = detectRedFlagsInMessages(messages);
    }

    // Build scoring context
    const context: ScoringContext = {
      checklist,
      escalationTriggered,
      escalationLevel,
      redFlagsDetected,
    };

    // Compute scorecard
    const scorecard = computeScorecard(context);

    // Save scores to database
    await this.update(checklistId, {
      ...(linkedEscalationId ? { escalationId: linkedEscalationId } : {}),
      coverageScore: scorecard.coverageScore.toFixed(2),
      safetyScore: scorecard.safetyScore.toFixed(2),
      engagementScore: scorecard.engagementScore.toFixed(2),
      overallScore: scorecard.overallScore.toFixed(2),
      severity: scorecard.severity,
      missingItems: scorecard.missingItems as unknown as Record<string, unknown>,
      scoreExplanation: scorecard.explanation as unknown as Record<string, unknown>,
    });

    logger.info('Scorecard computed and saved', {
      checklistId,
      overallScore: scorecard.overallScore,
      severity: scorecard.severity,
    });

    return scorecard;
  }

  /**
   * The transcript of the call this checklist covers: the checklist's own,
   * else the call record's, else the realtime streaming session for the
   * call's SID (the only place a realtime call records it).
   */
  async findCallTranscriptId(checklist: InteractionChecklist): Promise<string | null> {
    if (checklist.transcriptId) return checklist.transcriptId;
    if (!checklist.callRecordId) return null;

    const [callRecord] = await db
      .select({ transcriptId: callRecords.transcriptId, callSid: callRecords.twilioCallSid })
      .from(callRecords)
      .where(eq(callRecords.id, checklist.callRecordId))
      .limit(1);
    if (!callRecord) return null;
    if (callRecord.transcriptId) return callRecord.transcriptId;

    const [session] = await db
      .select({ transcriptId: streamingSessions.transcriptId })
      .from(streamingSessions)
      .where(
        and(eq(streamingSessions.callSid, callRecord.callSid), isNotNull(streamingSessions.transcriptId))
      )
      .limit(1);
    return session?.transcriptId ?? null;
  }

  async findEscalationsForTranscript(
    transcriptId: string
  ): Promise<Array<{ id: string; level: 'moderate' | 'urgent' | 'emergency' }>> {
    return db
      .select({ id: escalations.id, level: escalations.level })
      .from(escalations)
      .where(eq(escalations.transcriptId, transcriptId));
  }

  async findTranscriptMessages(
    transcriptId: string
  ): Promise<Array<{ role?: string; content?: string }>> {
    const [transcript] = await db
      .select({ messages: transcripts.messages })
      .from(transcripts)
      .where(eq(transcripts.id, transcriptId))
      .limit(1);
    return (transcript?.messages as Array<{ role?: string; content?: string }> | undefined) ?? [];
  }

  /**
   * Get scorecard for a checklist (compute if not already saved)
   */
  async getScorecard(checklistId: string): Promise<InteractionScorecard | null> {
    const checklist = await this.findById(checklistId);
    if (!checklist) {
      return null;
    }

    // If scores already computed, return them
    if (checklist.overallScore !== null) {
      return {
        coverageScore: parseFloat(checklist.coverageScore || '0'),
        safetyScore: parseFloat(checklist.safetyScore || '0'),
        engagementScore: parseFloat(checklist.engagementScore || '0'),
        overallScore: parseFloat(checklist.overallScore || '0'),
        severity: (checklist.severity || 'yellow') as InteractionSeverity,
        explanation: (checklist.scoreExplanation as ScoreExplanation) || {
          coverage: '',
          safety: '',
          engagement: '',
          missingItems: [],
        },
        missingItems: (checklist.missingItems as MissingChecklistItem[]) || [],
      };
    }

    // Compute and save scorecard
    return this.computeAndSaveScorecard(checklistId);
  }

  /**
   * Update interaction outcome and recalculate scores
   */
  async setOutcome(
    checklistId: string,
    outcome: InteractionOutcome,
    channel?: 'call' | 'sms'
  ): Promise<InteractionChecklist> {
    const checklist = await this.update(checklistId, {
      outcome,
      channel,
    });

    // Recompute scorecard with new outcome
    await this.computeAndSaveScorecard(checklistId);

    // Resolve protocol dependency if linked
    if (checklist.scheduledTouchpointId) {
      await patientProtocolRepository.recordTouchpointOutcome(
        checklist.scheduledTouchpointId,
        outcome
      );
    }

    return checklist;
  }

  /**
   * Link an escalation to a checklist
   */
  async linkEscalation(checklistId: string, escalationId: string): Promise<InteractionChecklist> {
    return this.update(checklistId, {
      escalationId,
    });
  }

  /**
   * Find checklists with incomplete items for a patient
   */
  async findIncompleteForPatient(patientId: string): Promise<InteractionChecklist[]> {
    const checklists = await this.findByPatientId(patientId);

    // Filter to those with missing required items
    return checklists.filter(checklist => {
      const expectedItems = (checklist.expectedItems as ChecklistItemDefinition[]) || [];
      const completedItems = (checklist.completedItems as CompletedChecklistItem[]) || [];
      const completedKeys = new Set(completedItems.map(item => item.key));

      const requiredItems = expectedItems.filter(item => item.required);
      const missingRequired = requiredItems.filter(item => !completedKeys.has(item.key));

      return missingRequired.length > 0;
    });
  }

  /**
   * Find checklists by outcome type
   */
  async findByOutcome(outcome: InteractionOutcome | InteractionOutcome[]): Promise<InteractionChecklist[]> {
    const outcomes = Array.isArray(outcome) ? outcome : [outcome];
    return db
      .select()
      .from(interactionChecklists)
      .where(inArray(interactionChecklists.outcome, outcomes))
      .orderBy(desc(interactionChecklists.startedAt));
  }

  /**
   * Find recently unreachable patients (no_answer or voicemail outcomes)
   */
  async findRecentUnreachable(limit: number = 20): Promise<Array<{
    patientId: string;
    consecutiveAttempts: number;
    lastAttemptAt: Date;
    lastChecklist: InteractionChecklist;
  }>> {
    // Get recent checklists with unreachable outcomes
    const unreachableChecklists = await db
      .select()
      .from(interactionChecklists)
      .where(inArray(interactionChecklists.outcome, ['no_answer', 'voicemail']))
      .orderBy(desc(interactionChecklists.startedAt))
      .limit(100);

    // Group by patient and count consecutive attempts
    const patientMap = new Map<string, {
      patientId: string;
      consecutiveAttempts: number;
      lastAttemptAt: Date;
      lastChecklist: InteractionChecklist;
    }>();

    for (const checklist of unreachableChecklists) {
      const existing = patientMap.get(checklist.patientId);
      if (!existing) {
        patientMap.set(checklist.patientId, {
          patientId: checklist.patientId,
          consecutiveAttempts: 1,
          lastAttemptAt: checklist.startedAt,
          lastChecklist: checklist,
        });
      } else {
        existing.consecutiveAttempts++;
      }
    }

    // Sort by consecutive attempts and limit
    return Array.from(patientMap.values())
      .sort((a, b) => b.consecutiveAttempts - a.consecutiveAttempts)
      .slice(0, limit);
  }

  /**
   * Find low-score interactions that may need follow-up
   */
  async findLowScoreInteractions(
    threshold: number = 60,
    limit: number = 20
  ): Promise<InteractionChecklist[]> {
    return db
      .select()
      .from(interactionChecklists)
      .where(
        and(
          isNotNull(interactionChecklists.overallScore),
          lt(interactionChecklists.overallScore, threshold.toString())
        )
      )
      .orderBy(desc(interactionChecklists.startedAt))
      .limit(limit);
  }

  /**
   * Find checklists by severity
   */
  async findBySeverity(severity: InteractionSeverity): Promise<InteractionChecklist[]> {
    return db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.severity, severity))
      .orderBy(desc(interactionChecklists.startedAt));
  }

  /**
   * Get scoring statistics for a patient protocol
   */
  async getProtocolScoringStats(patientProtocolId: string): Promise<{
    totalInteractions: number;
    averageOverallScore: number;
    averageCoverageScore: number;
    averageSafetyScore: number;
    averageEngagementScore: number;
    severityCounts: Record<InteractionSeverity, number>;
    outcomeCounts: Record<string, number>;
  }> {
    const checklists = await this.findByPatientProtocolId(patientProtocolId);

    const totalInteractions = checklists.length;
    if (totalInteractions === 0) {
      return {
        totalInteractions: 0,
        averageOverallScore: 0,
        averageCoverageScore: 0,
        averageSafetyScore: 0,
        averageEngagementScore: 0,
        severityCounts: { green: 0, yellow: 0, red: 0 },
        outcomeCounts: {},
      };
    }

    // Calculate averages
    const scores = checklists.map(c => ({
      overall: parseFloat(c.overallScore || '0'),
      coverage: parseFloat(c.coverageScore || '0'),
      safety: parseFloat(c.safetyScore || '0'),
      engagement: parseFloat(c.engagementScore || '0'),
    }));

    const averageOverallScore = scores.reduce((a, b) => a + b.overall, 0) / totalInteractions;
    const averageCoverageScore = scores.reduce((a, b) => a + b.coverage, 0) / totalInteractions;
    const averageSafetyScore = scores.reduce((a, b) => a + b.safety, 0) / totalInteractions;
    const averageEngagementScore = scores.reduce((a, b) => a + b.engagement, 0) / totalInteractions;

    // Count severities
    const severityCounts: Record<InteractionSeverity, number> = { green: 0, yellow: 0, red: 0 };
    for (const checklist of checklists) {
      const severity = (checklist.severity || 'yellow') as InteractionSeverity;
      severityCounts[severity]++;
    }

    // Count outcomes
    const outcomeCounts: Record<string, number> = {};
    for (const checklist of checklists) {
      const outcome = checklist.outcome || 'unknown';
      outcomeCounts[outcome] = (outcomeCounts[outcome] || 0) + 1;
    }

    return {
      totalInteractions,
      averageOverallScore,
      averageCoverageScore,
      averageSafetyScore,
      averageEngagementScore,
      severityCounts,
      outcomeCounts,
    };
  }

  // =============================================================================
  // CARE MANAGEMENT NOTE METHODS
  // =============================================================================

  /**
   * Save a care management note for an interaction checklist
   */
  async saveCareManagementNote(checklistId: string, note: string): Promise<InteractionChecklist> {
    logger.info('Saving care management note', { checklistId, noteLength: note.length });

    const result = await db
      .update(interactionChecklists)
      .set({
        careManagementNote: note,
        updatedAt: new Date()
      })
      .where(eq(interactionChecklists.id, checklistId))
      .returning();

    return result[0];
  }

  /**
   * Get care management note for an interaction checklist
   */
  async getCareManagementNote(checklistId: string): Promise<string | null> {
    const result = await db
      .select({ careManagementNote: interactionChecklists.careManagementNote })
      .from(interactionChecklists)
      .where(eq(interactionChecklists.id, checklistId))
      .limit(1);

    return result[0]?.careManagementNote || null;
  }

  /**
   * Find checklist by scheduled touchpoint ID
   */
  async findByScheduledTouchpointId(scheduledTouchpointId: string): Promise<InteractionChecklist | undefined> {
    const result = await db
      .select()
      .from(interactionChecklists)
      .where(eq(interactionChecklists.scheduledTouchpointId, scheduledTouchpointId))
      .limit(1);
    return result[0];
  }
}

export const interactionChecklistRepository = new InteractionChecklistRepository();
