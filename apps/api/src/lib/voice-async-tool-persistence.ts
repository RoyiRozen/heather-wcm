import { createLogger } from '../../../../packages/common/src/logger';
import { emitSymptomRecorded, emitTeachBackResult } from './live-reasoning';
import { processMedicationAdherenceToolCall } from '../../../../packages/triage/src/escalation-detector';
import { teachBackRepository } from '../../../../packages/storage/src/repositories/teach-back-repository';
import { teachBackAttemptRepository } from '../../../../packages/storage/src/repositories/teach-back-attempt-repository';
import {
  canonicalizeConcernKey,
  clinicalConcernRepository,
} from '../../../../packages/storage/src/repositories/clinical-concern-repository';
import { evaluateSymptomWrite } from '../../../../packages/triage/src/symptom-grounding';
import { handleCoverageStatus } from '../../../../packages/triage/src/coverage-status-tool';
import {
  evaluateWeightLogForPatient,
  formatVoiceWeightLogToolResult,
  persistWeightLogFromEvaluation,
  type WeightSnapshot,
} from '../../../../packages/triage/src/weight-log-evaluation';
import {
  cappedPartialMessage,
  checkTeachBackRestatement,
  checkTeachBackRestatementV3,
  findTeachBackMustCover,
  type TeachBackV3Verdict,
  honestPartialMessage,
  NO_PATIENT_RESTATEMENT_MESSAGE,
  patientWordsFromTurns,
  type TeachBackRestatementVerdict,
} from './teach-back-restatement-check';
import { TEACH_BACK_V3_OUTCOME_SCORE, TEACH_BACK_V3_RECORDED_RESULT, type TeachBackV3Stage } from './teach-back-v3/types';
import { isEdTeachbackOnePassEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { AS_NEEDED_DECLINED_RESULT, asNeededMedicineBasis } from '../../../../packages/triage/src/ed-as-needed-medicine';
import { topicForItemKey } from './teach-back-v2/topics';

const logger = createLogger('voice-async-tool-persistence');

function parseToolArgs(functionArgs: string | object): Record<string, unknown> | { error: string } {
  if (typeof functionArgs === 'string') {
    try {
      return JSON.parse(functionArgs) as Record<string, unknown>;
    } catch {
      return { error: 'invalid_json' };
    }
  }
  return functionArgs as Record<string, unknown>;
}

/**
 * Evaluate weight against phase-cached prior reading (sync), return structured result to the
 * model, then persist + optional auto-escalation in the background.
 */
export async function executeVoiceWeightLog(
  patientId: string,
  functionArgs: string | object,
  options?: {
    cachedPrevious?: WeightSnapshot | null;
    transcriptId?: string;
    autoEscalate?: boolean;
    reportedTranscript?: string;
    useDevPatientClock?: boolean;
    /**
     * Block 15: who is actually notified, for the spoken confirmation line.
     * `commitment*` (Block 1.2, CTP #3) is the form used in follow-up
     * PROMISES — "Kay, Jeanette, and your care team" — so no named person is
     * ever personally on the hook for a clinical follow-up.
     */
    destinationLabel?: { en: string; es: string; commitmentEn?: string; commitmentEs?: string };
  }
): Promise<Record<string, unknown> | { error: string }> {
  const parsed = parseToolArgs(functionArgs);
  if ('error' in parsed) {
    return { error: String((parsed as { error: unknown }).error) };
  }

  const weightLbs = parsed.weightLbs;
  if (!patientId) {
    return { error: 'Missing patientId for weight log' };
  }
  if (typeof weightLbs !== 'number' || !Number.isFinite(weightLbs)) {
    return { error: 'weightLbs must be a finite number' };
  }

  try {
    const evaluation = await evaluateWeightLogForPatient(patientId, functionArgs, {
      cachedPrevious: options?.cachedPrevious ?? null,
      persistence: 'async',
      reportedTranscript: options?.reportedTranscript,
      useDevPatientClock: options?.useDevPatientClock,
    });

    // Single writer for the weight alert (2026-08-20): when the evaluation
    // recommends an escalation, persist + escalate SYNCHRONOUSLY inside the
    // tool so the result already carries the outcome — the model never calls
    // create_escalation for weight, so the two-writer race (background
    // auto-escalation vs. the model's own call → duplicate_existing → "I
    // cannot confirm") is gone. 2.1 took the SMS send off this path, so the
    // await is bounded by the 1.5 s notify race, well inside the tool budget.
    // Non-escalating readings keep the background write so the turn stays fast.
    const shouldEscalateNow =
      evaluation.escalationRecommended === true && evaluation.needsConfirmation !== true;

    if (shouldEscalateNow) {
      try {
        const persisted = await persistWeightLogFromEvaluation(patientId, evaluation, {
          transcriptId: options?.transcriptId,
          autoEscalate: options?.autoEscalate ?? true,
          destinationLabel:
            options?.destinationLabel?.commitmentEn ?? options?.destinationLabel?.en,
        });
        return formatVoiceWeightLogToolResult(evaluation, 'en', {
          destinationLabel: options?.destinationLabel,
          escalationOutcome: persisted.escalationStatus
            ? {
                status: persisted.escalationStatus,
                escalationId: persisted.escalationId ?? null,
              }
            : undefined,
        });
      } catch (error) {
        logger.error('Synchronous weight escalation failed', error, {
          callflowEvent: 'voice.escalation.tool_error',
          patientId,
          weightLbs,
        });
        const label =
          options?.destinationLabel?.commitmentEn ?? options?.destinationLabel?.en ?? 'your care team';
        return {
          status: 'error',
          recorded: false,
          speakToPatient: `Say: "I wasn't able to send that to ${label} just now, so please call them yourself today about this weight change — and if it gets worse, call nine-one-one." Do not say the team has been notified.`,
        };
      }
    }

    void persistWeightLogFromEvaluation(patientId, evaluation, {
      transcriptId: options?.transcriptId,
      autoEscalate: options?.autoEscalate ?? true,
      destinationLabel:
        options?.destinationLabel?.commitmentEn ?? options?.destinationLabel?.en,
    })
      .then(({ weightLogId }) => {
        logger.info('Background weight log persistence complete', {
          patientId,
          weightLogId,
          escalationRecommended: evaluation.escalationRecommended,
        });
      })
      .catch((error) => {
        logger.error('Background weight log persistence failed', error, {
          patientId,
          weightLbs,
        });
      });

    return formatVoiceWeightLogToolResult(evaluation, 'en', {
      destinationLabel: options?.destinationLabel,
    });
  } catch (error) {
    logger.error('Weight evaluation failed', error, { patientId, weightLbs });
    return {
      error: error instanceof Error ? error.message : 'Weight evaluation failed',
    };
  }
}

/** @deprecated Use executeVoiceWeightLog */
export function startVoiceAsyncWeightLog(
  patientId: string,
  functionArgs: string | object
): Record<string, unknown> {
  logger.warn('startVoiceAsyncWeightLog called synchronously; use executeVoiceWeightLog instead');
  return {
    error: 'Use executeVoiceWeightLog (async) for voice weight logging',
    patientId,
    functionArgs,
  };
}

/**
 * Acknowledge medication adherence immediately; persist in the background.
 */
export function startVoiceAsyncMedicationAdherence(
  patientId: string,
  functionArgs: string | object,
  transcriptId?: string,
  /** ED pilot (WS-C): the call is on the ED lane (the router resolves it; HF = absent). */
  options: {
    edLane?: boolean;
    /**
     * R2 P2-22: this medicine's own text as the call knows it (its line from the
     * medication rows, and its discharge lines), the same text the writer reads.
     * Absent or empty = not known on the call.
     */
    medicineTexts?: readonly string[];
  } = {}
): Record<string, unknown> {
  const parsed = parseToolArgs(functionArgs);
  if ('error' in parsed) {
    return parsed;
  }

  const medicationName = parsed.medicationName;
  const taken = parsed.taken;

  if (!patientId) {
    return { error: 'Missing patientId for medication adherence' };
  }
  if (typeof medicationName !== 'string' || !medicationName.trim()) {
    return { error: 'medicationName is required' };
  }
  if (typeof taken !== 'boolean') {
    return { error: 'taken must be a boolean' };
  }

  // ED pilot (WS-C): the lane rides along so the writer runs the as-needed check
  // (and reads the patient for it) only on an ED call. Omitted = today's call.
  void processMedicationAdherenceToolCall(
    patientId,
    functionArgs,
    transcriptId,
    ...(options.edLane === true ? [{ edLane: true }] : [])
  ).catch((error) => {
    logger.error('Background medication adherence persistence failed', error, {
      patientId,
      medicationName,
      taken,
    });
  });

  // ED pilot program (WS-C, 6.3.3, ED_TEACHBACK_ONE_PASS): an as-needed medicine
  // the patient does not want is not a missed dose. The background write decides
  // the alert from what is on file; the spoken reply must agree with it (R2
  // P2-22): L4 only when this medicine's own text on the call says as needed
  // (the same rule and text the writer reads). When the name alone looks
  // as-needed but its text is not known on the call, a neutral reply: never
  // "it's only there if you need it" while the writer might raise the alert.
  if (
    taken === false &&
    options.edLane === true &&
    isEdTeachbackOnePassEnabled() &&
    !parsed.notTakenReason &&
    parsed.needsRefill !== true &&
    parsed.refillReceived !== true
  ) {
    const known = options.medicineTexts && options.medicineTexts.length > 0 ? options.medicineTexts : null;
    if (known && asNeededMedicineBasis({ name: medicationName, texts: known })) {
      return {
        status: 'success',
        message: AS_NEEDED_DECLINED_RESULT,
        speakToPatient:
          // Nov 4, 2026 (Ankit Day 2: "Yeah, I was able to pick it up" heard L4): L4
          // answers a patient who does not want it, not one who just picked it up.
          'If they said they do not want it or have not needed it, say: "That\'s okay. It\'s only there if you need it." If they only told you they have it or picked it up, do not say that: say you are glad they have it and that it is there for when they need it. Do not say you cannot advise skipping it. Then ask your next question in the same reply.',
        medicationName,
        taken,
        persistence: 'async',
      };
    }
    if (!known && asNeededMedicineBasis({ name: medicationName })) {
      return {
        status: 'success',
        message: `Noted ${medicationName}; charting will finish in the background.`,
        speakToPatient:
          'Acknowledge it in a few words and go on. Do not say it is fine to skip it, and do not say it was recorded as missed. Then ask your next question in the same reply.',
        medicationName,
        taken,
        persistence: 'async',
      };
    }
  }

  return {
    status: 'success',
    message: `Recorded ${medicationName} (${taken ? 'taken' : 'missed'}); charting will finish in the background.`,
    // Without this the model reads "Recorded ..." and says exactly that back to
    // the patient, which lands as a beat of silence followed by "that's
    // recorded" — socially odd, and it tells them nothing they need. The fix is
    // to stop it STANDING ALONE, not to strip the human beat out entirely.
    speakToPatient:
      'Do not read this status back or tell the patient the dose was recorded. A short acknowledgement is fine, but the next check-in question has to ride in the same reply — never leave the acknowledgement as the whole turn.',
    medicationName,
    taken,
    persistence: 'async',
  };
}

/**
 * Record a non-escalating symptom as a clinical-concern observation (2.3,
 * 2026-08-20). Acknowledged instantly; persisted in the background. This is
 * what lets Heather stop saying "I can't record your symptoms" — she can, and
 * the care team sees it on the dashboard and in the post-call note.
 */
export function startVoiceAsyncSymptomReport(
  patientId: string,
  functionArgs: string | object,
  options?: {
    transcriptId?: string;
    destinationLabel?: string;
    /**
     * Block 1.3 (CTP #3): the patient's turns from THIS call. When provided, a
     * symptom whose quote does not appear in them is DROPPED — the Aug 21 Kay
     * call recorded dizziness she never mentioned. Omitted (SMS, evals) = the
     * previous behaviour.
     */
    livePatientTurns?: string[];
  }
): Record<string, unknown> {
  const parsed = parseToolArgs(functionArgs);
  if ('error' in parsed) {
    return parsed;
  }

  const symptom = parsed.symptom;
  const patientWords = parsed.patientWords;
  const severity = parsed.severity;
  const trajectory = parsed.trajectory;

  if (!patientId) {
    return { error: 'Missing patientId for symptom report' };
  }
  if (typeof symptom !== 'string' || !symptom.trim()) {
    return { error: 'symptom is required' };
  }
  if (typeof patientWords !== 'string' || !patientWords.trim()) {
    return { error: 'patientWords is required (verbatim from this call)' };
  }
  if (severity !== 'healthy' && severity !== 'watch') {
    return {
      status: 'refused',
      error: 'severity_out_of_scope',
      message:
        'Use create_escalation / triage_escalation for this. log_symptom_report only records stable, mild, improving, or resolved symptoms.',
    };
  }
  if (
    trajectory !== 'new' &&
    trajectory !== 'unchanged' &&
    trajectory !== 'improving' &&
    trajectory !== 'resolved'
  ) {
    return { error: 'trajectory must be one of: new, unchanged, improving, resolved' };
  }

  const onset = typeof parsed.onset === 'string' && parsed.onset.trim() ? parsed.onset.trim() : null;
  const comparedToBaseline =
    typeof parsed.comparedToBaseline === 'string' && parsed.comparedToBaseline.trim()
      ? parsed.comparedToBaseline.trim()
      : null;
  const title = symptom.trim().slice(0, 120);
  const label = options?.destinationLabel?.trim() || 'your care team';

  // Block 1.3 (CTP #3): evidence gate. The symptom is persisted only when the
  // patient's own words for it appear in this call's patient turns. Aug 21:
  // "Did you add dizziness? Because I didn't say dizziness."
  if (options?.livePatientTurns && options.livePatientTurns.length > 0) {
    const verdict = evaluateSymptomWrite(
      { symptom: title, patientQuote: patientWords, assessment: undefined },
      options.livePatientTurns
    );
    if (!verdict.allowed) {
      logger.warn('Ungrounded symptom dropped', {
        callflowEvent: 'symptom.ungrounded_dropped',
        patientId,
        symptom: title,
        quote: patientWords.trim().slice(0, 200),
        reason: verdict.reason,
        overlap: Number(verdict.overlap.toFixed(2)),
      });
      return {
        status: 'refused',
        recorded: false,
        error: 'symptom_not_grounded',
        message: verdict.message,
        speakToPatient:
          'Do not tell the patient anything was recorded. If you believe you heard this symptom, ask them about it directly and record what they answer.',
      };
    }
  }

  void clinicalConcernRepository
    .recordObservation({
      patientId,
      canonicalKey: canonicalizeConcernKey(symptom),
      category: 'symptom',
      title,
      trajectory,
      severity,
      summary: `${symptom.trim()}: ${trajectory}${onset ? `, since ${onset}` : ''}${
        comparedToBaseline ? ` (${comparedToBaseline})` : ''
      }`,
      observedAt: new Date(),
      source: 'realtime_symptom_report',
      createdBy: 'voice_tool',
      transcriptId: options?.transcriptId ?? null,
      evidence: [{ quote: patientWords.trim() }],
    })
    .then(() => {
      // G4 — a symptom that reached THIS tool is by construction one that did
      // not escalate (`severity` is refused above unless it is healthy/watch),
      // so the pane gets both halves of the moment: what Heather noticed, and
      // the tier decision that followed it. An empty Tier column while a
      // symptom is being recorded would read as "not decided yet" when it has
      // been decided. Flag-gated and fire-and-forget inside the publisher.
      try {
        emitSymptomRecorded({
          patientId,
          transcriptId: options?.transcriptId ?? null,
          symptom: title,
          trajectory,
        });
      } catch (emitError) {
        logger.warn('Live symptom reasoning emit failed (non-blocking)', {
          patientId,
          error: emitError instanceof Error ? emitError.message : String(emitError),
        });
      }
    })
    .catch((error) => {
      logger.error('Background symptom report persistence failed', error, {
        patientId,
        symptom,
      });
    });

  return {
    status: 'success',
    persistence: 'async',
    recorded: true,
    symptom: title,
    trajectory,
    speakToPatient: `Do not read this back as "recorded". One warm acknowledgement and the next question in the same reply. If the patient asks whether it was noted, say ${label} will see it in today's call summary.`,
  };
}

/**
 * ED transitions (dark behind FEATURE_ED_TRANSITIONS) — record what the patient
 * said about their coverage.
 *
 * Unlike the adherence/symptom handlers this one AWAITS: the result tells the
 * model whether the answer matched the registration record, and the write is a
 * single insert plus at most one read-and-insert. A failure returns an error
 * object rather than throwing into the call loop.
 *
 * The tool never stores a member or policy number — `validateCoverageStatusArgs`
 * refuses a `planLabel` carrying a long digit run.
 */
export async function executeVoiceCoverageStatus(
  patientId: string,
  functionArgs: string | object,
  options?: { transcriptId?: string }
): Promise<Record<string, unknown> | { error: string }> {
  try {
    const result = await handleCoverageStatus({
      patientId,
      transcriptId: options?.transcriptId,
      channel: 'voice',
      args: functionArgs,
    });
    if ('error' in result) return result;
    return {
      ...result,
      speakToPatient:
        'Do not read this back or repeat any plan name or number. Thank them briefly and move on; if they were unsure, say the team will check.',
    };
  } catch (error) {
    logger.error('Coverage status persistence failed', error, { patientId });
    return { error: 'Failed to record coverage status' };
  }
}

/**
 * ED pilot — record one teach-back outcome, acknowledged instantly and
 * persisted in the background.
 *
 * Same shape as the adherence handler above: the write must never sit on the
 * voice turn's critical path, and a failed write must never throw into the call
 * loop. A lost comprehension row costs the study one data point; a thrown error
 * costs the patient their call.
 *
 * The repository upserts on (transcriptId, itemKey), so the model logging the
 * same item twice (typically before and after a re-teach) records where the
 * patient finally landed rather than double-counting.
 *
 * `restatement` (P0-5): the patient's own turns since this item was asked, and
 * whether `no_patient_restatement` was already returned for it on this call.
 * When present, the quote is checked against those turns before anything is
 * written (see `teach-back-restatement-check.ts`). Absent = no check, which is
 * only the case for callers other than the live voice router.
 */
export function startVoiceAsyncTeachBackResult(
  patientId: string,
  functionArgs: string | object,
  options?: {
    transcriptId?: string;
    diagnosis?: string;
    phase?: string;
    restatement?: {
      patientTurns: readonly string[];
      alreadyRefused: boolean;
      /** The call's language, for the item's `mustCover` list. */
      language?: string | null;
      /** Results already saved for this item on this call (the server's own count). */
      priorLogsForItem?: number;
    };
    /**
     * ED_TEACHBACK_ONE_PASS (WS-C): this is an ED item (not wound care) with the
     * switch on. One pass: no refusal, no coverage gate, no ask-again message;
     * the quote-heard check stores `unscorable` with the patient's real words.
     * The row also lands on the attempt ledger with its topic and 0 to 3 score.
     */
    teachBackV3?: {
      /** `post` on the Day 0 in-ED session, `recheck` on later contacts. */
      stage: TeachBackV3Stage;
      /** The episode scope for the attempt row; without one only the projection row is written. */
      episodeKey?: string | null;
    };
  }
): Record<string, unknown> {
  const parsed = parseToolArgs(functionArgs);
  if ('error' in parsed) {
    return parsed;
  }
  if (options?.teachBackV3) {
    return startVoiceAsyncTeachBackResultV3(patientId, parsed, { ...options, teachBackV3: options.teachBackV3 });
  }

  const itemKey = parsed.itemKey;
  const outcome = parsed.outcome;

  if (!patientId) {
    return { error: 'Missing patientId for teach-back result' };
  }
  if (typeof itemKey !== 'string' || !itemKey.trim()) {
    return { error: 'itemKey is required' };
  }
  if (outcome !== 'correct' && outcome !== 'partial' && outcome !== 'incorrect') {
    return { error: 'outcome must be one of: correct, partial, incorrect' };
  }

  const attempts =
    typeof parsed.attempts === 'number' && Number.isFinite(parsed.attempts)
      ? Math.max(1, Math.round(parsed.attempts))
      : 1;

  // Closed-loop enforcement (EM-TeBa / AHRQ Tool 5): a re-teach that was never
  // re-elicited is a survey, not teach-back — the model must re-ask and hear
  // the patient's restatement before scoring. Enforced here because prompt
  // rules alone have not held in this repo (precedent: reroute_call's
  // consent_required gate). Nothing is persisted on this path.
  if (parsed.reTaught === true && attempts < 2) {
    return {
      status: 'error',
      error: 're_elicit_required',
      message:
        'You re-taught this item but have not heard the patient say it back again. Re-ask the item, listen to their restatement, and log the outcome of the FINAL attempt (attempts must count the re-ask).',
    };
  }
  // P0-5: the quote is the gate, not `attempts` / `reTaught`. In memory and
  // synchronous, so it adds nothing to the voice turn. A refusal persists
  // nothing; a cap stores `partial` with the patient's own turns as the words
  // (the second reader scores that column as "the patient's exact words").
  const missingConcepts = Array.isArray(parsed.missingConcepts)
    ? parsed.missingConcepts.filter((c): c is string => typeof c === 'string')
    : null;

  let storedOutcome: 'correct' | 'partial' | 'incorrect' = outcome;
  let storedPatientWords = typeof parsed.patientWords === 'string' ? parsed.patientWords : null;
  let restatementVerdict: TeachBackRestatementVerdict = { verdict: 'accept' };
  if (options?.restatement) {
    restatementVerdict = checkTeachBackRestatement({
      outcome,
      patientWords: storedPatientWords,
      patientTurns: options.restatement.patientTurns,
      restatementAlreadyRefused: options.restatement.alreadyRefused,
      mustCover: findTeachBackMustCover(itemKey.trim(), options.restatement.language),
      missingConcepts,
    });
    if (restatementVerdict.verdict === 'refuse_no_restatement') {
      return {
        status: 'error',
        error: 'no_patient_restatement',
        message: NO_PATIENT_RESTATEMENT_MESSAGE,
      };
    }
    if (restatementVerdict.verdict === 'cap_partial') {
      storedOutcome = 'partial';
      storedPatientWords = patientWordsFromTurns(options.restatement.patientTurns);
    }
  }

  void teachBackRepository
    .recordResult({
      patientId,
      transcriptId: options?.transcriptId ?? null,
      itemKey: itemKey.trim(),
      diagnosis: options?.diagnosis ?? null,
      outcome: storedOutcome,
      attempts,
      reTaught: parsed.reTaught === true,
      patientWords: storedPatientWords,
      missingConcepts,
      phase: options?.phase ?? null,
    })
    .then(() => {
      // G2 / G4 — AFTER the persist resolves, never before, and never awaited
      // by the tool result above. The Comprehension card updates the item in
      // place during the call, and a partial/incorrect item becomes a line on
      // the reasoning pane. Both are flag-gated inside `emitTeachBackResult`;
      // both are views, so a failure here logs and stops.
      try {
        emitTeachBackResult({
          patientId,
          transcriptId: options?.transcriptId ?? null,
          itemKey: itemKey.trim(),
          outcome: storedOutcome,
          attempts,
          reTaught: parsed.reTaught === true,
        });
      } catch (emitError) {
        // Its own catch, so a view failure is never logged (or diagnosed) as a
        // lost comprehension row. The write already succeeded.
        logger.warn('Live teach-back emit failed (non-blocking)', {
          patientId,
          itemKey,
          error: emitError instanceof Error ? emitError.message : String(emitError),
        });
      }
    })
    .catch((error) => {
      logger.error('Background teach-back persistence failed', error, {
        patientId,
        itemKey,
        outcome,
      });
    });

  if (restatementVerdict.verdict === 'cap_partial') {
    // No "acknowledge warmly" here: that line is what let "You've got it"
    // follow a restatement the patient never gave.
    return {
      status: 'success',
      itemKey,
      outcome: storedOutcome,
      downgradedFrom: outcome,
      check: restatementVerdict.reason,
      persistence: 'async',
      message: cappedPartialMessage(restatementVerdict),
      speakToPatient:
        'Do NOT read this back or tell the patient they were graded or scored. Do not say they got it.',
    };
  }

  if (outcome !== 'correct') {
    // An honest partial/incorrect. "Acknowledge warmly and continue" here is
    // what let a partial answer end in praise; say what to do instead. The
    // attempt count is the larger of the model's and the server's own, so an
    // under-reported count cannot keep the patient in a quiz loop.
    const effectiveAttempts = Math.max(attempts, (options?.restatement?.priorLogsForItem ?? 0) + 1);
    return {
      status: 'success',
      itemKey,
      outcome,
      persistence: 'async',
      message: honestPartialMessage(effectiveAttempts, restatementVerdict),
      speakToPatient:
        'Do NOT read this back or tell the patient they were graded, scored, correct, or incorrect.',
    };
  }

  return {
    status: 'success',
    itemKey,
    outcome,
    persistence: 'async',
    // Teach-back grading is internal bookkeeping. Read aloud it turns a warm
    // closed-loop moment into a test result being announced to the patient,
    // which is exactly the dynamic teach-back is meant to avoid.
    speakToPatient:
      'Do NOT read this back or tell the patient they were graded, scored, correct, or incorrect. Acknowledge warmly in your own words and continue the conversation.',
  };
}

/**
 * Teach-back v3 (WS-C): one ED teach-back result, acknowledged at once and
 * persisted in the background. Never asks Heather to ask again: every result
 * is TEACH_BACK_V3_RECORDED_RESULT. Writes the per-call projection
 * (`teach_back_results`, which the next contacts' history reads) and, with an
 * episode scope, one attempt row (`teach_back_attempts`: topic, 0 to 3 score,
 * stage reassessment for Day 0 / retention later), so the gap profile reads it.
 */
function startVoiceAsyncTeachBackResultV3(
  patientId: string,
  parsed: Record<string, unknown>,
  options: {
    transcriptId?: string;
    diagnosis?: string;
    phase?: string;
    restatement?: { patientTurns: readonly string[]; language?: string | null };
    teachBackV3: { stage: TeachBackV3Stage; episodeKey?: string | null };
  }
): Record<string, unknown> {
  const itemKey = typeof parsed.itemKey === 'string' ? parsed.itemKey.trim() : '';
  const outcome = parsed.outcome;
  if (!patientId) return { error: 'Missing patientId for teach-back result' };
  if (!itemKey) return { error: 'itemKey is required' };
  if (outcome !== 'correct' && outcome !== 'partial' && outcome !== 'incorrect' && outcome !== 'unscorable') {
    return { error: 'outcome must be one of: correct, partial, incorrect, unscorable' };
  }
  const logged: TeachBackV3Verdict['outcome'] = outcome;
  const missingConcepts = Array.isArray(parsed.missingConcepts)
    ? parsed.missingConcepts.filter((c): c is string => typeof c === 'string')
    : null;
  const given = typeof parsed.patientWords === 'string' ? parsed.patientWords : null;
  // The quote-heard check runs whenever the live router passed the turns.
  const verdict: TeachBackV3Verdict = options.restatement
    ? checkTeachBackRestatementV3({
        outcome: logged,
        patientWords: given,
        patientTurns: options.restatement.patientTurns,
        missingConcepts,
      })
    : { outcome: logged, patientWords: given?.trim() || null };
  const stored = verdict.outcome;
  const reTaught = parsed.reTaught === true;
  const topic = topicForItemKey(itemKey);
  const attemptStage = options.teachBackV3.stage === 'post' ? 'reassessment' : 'retention';
  const transcriptId = options.transcriptId ?? null;
  const episodeKey = options.teachBackV3.episodeKey?.trim() || null;

  void (async () => {
    await teachBackRepository.recordResult({
      patientId,
      transcriptId,
      itemKey,
      diagnosis: options.diagnosis ?? null,
      outcome: stored,
      attempts: 1,
      reTaught,
      patientWords: verdict.patientWords,
      missingConcepts,
      phase: options.phase ?? null,
      ...(episodeKey ? { episodeKey } : {}),
    });
    if (episodeKey && topic) {
      const attemptNumber = transcriptId
        ? await teachBackAttemptRepository.nextAttemptNumber(transcriptId, itemKey, attemptStage).catch(() => 1)
        : 1;
      await teachBackAttemptRepository.recordAttempt({
        patientId,
        transcriptId,
        itemKey,
        episodeKey,
        stage: attemptStage,
        attemptNumber,
        outcome: stored,
        patientWords: verdict.patientWords,
        missingConcepts,
        diagnosis: options.diagnosis ?? null,
        language: options.restatement?.language ?? null,
        phase: options.phase ?? null,
        topic,
        score: TEACH_BACK_V3_OUTCOME_SCORE[stored],
      });
    }
    try {
      emitTeachBackResult({ patientId, transcriptId, itemKey, outcome: stored, attempts: 1, reTaught });
    } catch (emitError) {
      logger.warn('Live teach-back emit failed (non-blocking)', {
        patientId,
        itemKey,
        error: emitError instanceof Error ? emitError.message : String(emitError),
      });
    }
  })().catch((error) => {
    logger.error('Background teach-back persistence failed', error, { patientId, itemKey, outcome: stored });
  });

  const es = typeof options.restatement?.language === 'string' && options.restatement.language.trim().toLowerCase().startsWith('es');
  return {
    status: 'success',
    itemKey,
    outcome: stored,
    ...(stored !== outcome ? { downgradedFrom: outcome } : {}),
    ...(verdict.reason ? { check: verdict.reason } : {}),
    persistence: 'async',
    message: es ? TEACH_BACK_V3_RECORDED_RESULT.es : TEACH_BACK_V3_RECORDED_RESULT.en,
    speakToPatient: 'Do NOT read this back or tell the patient they were graded, scored, correct, or incorrect.',
  };
}

/**
 * Record the patient's BASELINE answer for one item — what they understood
 * before Heather taught anything about it on this contact.
 *
 * Same shape as `startVoiceAsyncTeachBackResult`: validate synchronously,
 * persist in the background, never throw into the call loop. A lost
 * comprehension row costs the study one data point; a thrown error costs the
 * patient their call.
 *
 * Writes to the ATTEMPT ledger (`teach_back_attempts`), not to the projection
 * table, because the projection is one row per (transcript, item) and the
 * post-teaching answer legitimately lands on that same row. The baseline is
 * only recoverable if it is a row of its own.
 *
 * An empty `patientWords` is allowed ONLY with outcome `unscorable`: an answer
 * with no words is not an answer, and calling it `incorrect` would misreport
 * the patient as having got it wrong when they simply never spoke.
 */
export function startVoiceAsyncBaselineUnderstanding(
  patientId: string,
  functionArgs: string | object,
  options?: {
    transcriptId?: string;
    episodeKey?: string;
    diagnosis?: string;
    language?: string;
    rubricVersion?: string;
    contentVersion?: string;
    phase?: string;
    /** ED_TEACHBACK_ONE_PASS (WS-C): the result never asks Heather to ask again. */
    teachBackV3?: boolean;
  }
): Record<string, unknown> {
  const parsed = parseToolArgs(functionArgs);
  if ('error' in parsed) return parsed;

  const itemKey = parsed.itemKey;
  const outcome = parsed.outcome;

  if (!patientId) return { error: 'Missing patientId for baseline understanding' };
  if (typeof itemKey !== 'string' || !itemKey.trim()) return { error: 'itemKey is required' };
  if (
    outcome !== 'correct' &&
    outcome !== 'partial' &&
    outcome !== 'incorrect' &&
    outcome !== 'unscorable'
  ) {
    return { error: 'outcome must be one of: correct, partial, incorrect, unscorable' };
  }

  const patientWords = typeof parsed.patientWords === 'string' ? parsed.patientWords.trim() : '';

  // A restatement with no words cannot be graded. Refusing here rather than
  // storing it is the same reasoning as the re_elicit_required gate above:
  // prompt rules alone have not held in this repo.
  if (!patientWords && outcome !== 'unscorable') {
    return {
      status: 'error',
      error: 'patient_words_required',
      message:
        "You recorded a graded baseline with no quote of what the patient said. Either quote their own words, or record outcome 'unscorable' if they only agreed, said nothing, or you could not make out their answer.",
    };
  }

  // The episode scope is what stops a `correct` from a previous ED visit
  // suppressing assessment in this one. Without it the row cannot be trusted
  // for memory, so refuse rather than write an unscopable attempt.
  const episodeKey = options?.episodeKey?.trim();
  if (!episodeKey) {
    logger.warn('Baseline understanding not recorded: no episode scope resolved', {
      patientId,
      itemKey,
    });
    return { error: 'No episode scope is available for this call; baseline not recorded.' };
  }

  const missingConcepts = Array.isArray(parsed.missingConcepts)
    ? parsed.missingConcepts.filter((c): c is string => typeof c === 'string')
    : null;

  void (async () => {
    const transcriptId = options?.transcriptId ?? null;
    // Attempt numbers are per (transcript, item, stage). A second baseline for
    // the same item on the same call is a genuine re-ask, not a duplicate, so
    // it gets its own number rather than overwriting the first answer.
    const attemptNumber = transcriptId
      ? await teachBackAttemptRepository
          .nextAttemptNumber(transcriptId, itemKey.trim(), 'baseline')
          .catch(() => 1)
      : 1;
    await teachBackAttemptRepository.recordAttempt({
      patientId,
      transcriptId,
      itemKey: itemKey.trim(),
      episodeKey,
      stage: 'baseline',
      attemptNumber,
      outcome,
      patientWords: patientWords || null,
      missingConcepts,
      rubricVersion: options?.rubricVersion ?? null,
      contentVersion: options?.contentVersion ?? null,
      diagnosis: options?.diagnosis ?? null,
      language: options?.language ?? null,
      phase: options?.phase ?? null,
    });
  })().catch((error) => {
    logger.error('Background baseline-understanding persistence failed', error, {
      patientId,
      itemKey,
      outcome,
    });
  });

  return {
    status: 'success',
    itemKey,
    outcome,
    stage: 'baseline',
    persistence: 'async',
    speakToPatient: options?.teachBackV3
      ? 'Do NOT tell the patient they were graded, scored, correct, or incorrect. Praise what they got right, add or correct anything in one or two sentences, record the same answer with log_teach_back_result, and move on.'
      : 'Do NOT tell the patient they were graded, scored, correct, or incorrect. Acknowledge what they got right warmly, then teach only what was missing and ask them to say it back again.',
  };
}
