import { weightLogRepository } from '../../../../packages/storage/src/repositories/weight-log-repository';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import { MEDICATION_ACCESS_REASON_LABELS, isMedicationAccessReason } from '../../../../packages/triage/src/medication-access';
import type { VoiceConversationPhase } from './voice-phase-config';
import { isFeatureEnabled } from './feature-flags';
import { loadUpcomingAppointments } from './appointments-context';

export type CallTopic =
  | 'symptoms'
  | 'weight'
  | 'meds'
  | 'appointments'
  | 'fluids_salt'
  | 'education';

export type TopicResolutionStatus = 'pending' | 'covered' | 'skipped' | 'not_applicable';

export type MarkChecklistTopicStatus =
  | 'covered'
  | 'skipped'
  | 'not_applicable'
  | 'patient_stable';

export type TopicStatusMap = Partial<Record<CallTopic, TopicResolutionStatus>>;

export interface CallAgenda {
  orderedTopics: CallTopic[];
  topicStatuses: TopicStatusMap;
  /**
   * Per-topic detail that replaces the generic agenda label when known
   * (FEATURE_APPOINTMENTS_CONTEXT pre-fills `appointments` with the soonest real
   * appointment, so Heather names it instead of asking "do you have a follow-up
   * scheduled?" about one already on the calendar).
   */
  topicDetails?: Partial<Record<CallTopic, string>>;
}

export interface StageAdvancementContext {
  userTurns: number;
  /** Assistant messages in this call (used so greeting does not end on "hello" alone). */
  assistantTurns: number;
  escalationDetected: boolean;
  agenda: CallAgenda;
  topicStatuses: TopicStatusMap;
  patientStable: boolean;
  /** Weight log returned escalationRecommended; hold stable fast-path until model responds. */
  toolsCalled: Set<string>;
  /**
   * WCM compliance gate: identity (name + DOB) confirmed. Greeting must NOT
   * advance into the PHI-bearing assessment phase until this is true. Defaults
   * true for callers/paths that don't run the gate (e.g. no patient context), so
   * existing advancement behavior is unchanged when the gate isn't in play.
   */
  identityVerified: boolean;
  /**
   * Hold the entry into wrap_up until the `appointments` topic is resolved, so
   * Heather asks about the follow-up appointment in the body of the call (it is
   * ordered last, after fluids/salt) rather than tacking it on after the closing
   * summary. Does NOT gate end_conversation, so the call can always close. On by
   * default (the follow-up is a standing agenda topic); a caller may pass false to
   * opt a scenario out.
   */
  requireAppointmentsBeforeWrapUp: boolean;
}

const DEFAULT_TOPIC_ORDER: CallTopic[] = [
  'symptoms',
  'weight',
  'meds',
  'fluids_salt',
  'appointments',
];

/**
 * Must be resolved before wrap-up, including when patient_stable fast-path applies.
 * These gate BOTH the phase machine (no wrap_up until resolved) and the
 * end_conversation guard (the call cannot end until resolved), which is why they
 * are the topics Heather never skips.
 *
 * `appointments` is a required topic (added 2026-09-15 at the team's request, to
 * force the follow-up ask the same way meds is forced). It was previously left out
 * because, as the LAST topic, the end_conversation gate could catch a skipped
 * appointment AFTER the closing summary — "the call sounded finished, then she
 * added 'let's see about your appointments'" — which read as robotic. We accept
 * that trade for reliability: it is ordered LAST (after fluids/salt) and held at
 * wrap_up entry (requireAppointmentsBeforeWrapUp) so she usually asks it in the
 * body; the end_conversation gate is the backstop for the times she still skips.
 * The bounded protocol-completion gate (MAX_PROTOCOL_GATE_REJECTIONS) means the
 * call can still always close.
 */
const REQUIRED_TOPICS: CallTopic[] = ['symptoms', 'weight', 'meds', 'fluids_salt', 'appointments'];

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isTopicResolved(status: TopicResolutionStatus | undefined): boolean {
  return status === 'covered' || status === 'skipped' || status === 'not_applicable';
}

function mergeTopicStatuses(
  base: TopicStatusMap,
  updates: TopicStatusMap
): TopicStatusMap {
  return { ...base, ...updates };
}

export function createEmptyTopicStatuses(): TopicStatusMap {
  return {};
}

export function createDefaultCallAgenda(
  topicStatuses: TopicStatusMap = createEmptyTopicStatuses(),
  topicDetails?: Partial<Record<CallTopic, string>>
): CallAgenda {
  const pending = DEFAULT_TOPIC_ORDER.filter((topic) => !isTopicResolved(topicStatuses[topic]));
  const resolved = DEFAULT_TOPIC_ORDER.filter((topic) => isTopicResolved(topicStatuses[topic]));
  return {
    orderedTopics: [...pending, ...resolved],
    topicStatuses: { ...topicStatuses },
    ...(topicDetails && Object.keys(topicDetails).length > 0 ? { topicDetails } : {}),
  };
}

export async function buildCallAgenda(
  patientId?: string,
  language: 'en' | 'es' = 'en'
): Promise<CallAgenda> {
  // Intentionally stays empty: no topic is pre-resolved before the call starts.
  // Kept so the shape of createDefaultCallAgenda's contract is explicit here.
  const preResolved: TopicStatusMap = {};
  const topicDetails: Partial<Record<CallTopic, string>> = {};

  if (patientId) {
    // A weight logged earlier today does NOT resolve the weight topic. Per
    // HF_SESSION_GOAL, weight is touched on EVERY call — it is the key
    // heart-failure metric. This used to set `preResolved.weight = 'covered'`,
    // which dropped weight from the CALL AGENDA block AND disarmed the
    // end_conversation completion gate, so a same-afternoon repeat call never
    // mentioned weight at all (confirmed on 2026-08-13: a 09:00 log silently
    // muted weight on all ten of that day's test calls). Instead the same-day
    // reading becomes a topic DETAIL — weight stays pending and required, but
    // Heather acknowledges the number rather than re-demanding it.
    try {
      const latestWeight = await weightLogRepository.findLatestByPatientId(patientId);
      if (latestWeight?.loggedAt && isSameCalendarDay(new Date(latestWeight.loggedAt), new Date())) {
        const loggedAt = new Date(latestWeight.loggedAt);
        const time = loggedAt.toLocaleString(language === 'es' ? 'es-US' : 'en-US', {
          hour: 'numeric',
          minute: '2-digit',
        });
        topicDetails.weight =
          language === 'es'
            ? `peso — ya registró ${latestWeight.weightLbs} libras hoy a las ${time}: reconócelo y confirma que nada ha cambiado desde entonces; no vuelvas a pedir el número`
            : `weight — already logged ${latestWeight.weightLbs} lb at ${time} today: acknowledge it and confirm nothing has changed since; do not re-ask for the number`;
      }
    } catch {
      // Non-fatal — agenda falls back to default ordering.
    }

    // Block 10 (2026-08-18): a refill request / access barrier reported on an
    // earlier call is VERIFIED on this one — "did it reach you?" — before any
    // other medication talk. Same detail-not-resolution pattern as the weight
    // line above: meds stays pending and required; Heather just opens with the
    // verification instead of a generic adherence question. Cleared when she
    // logs refillReceived=true (accessBarrierResolvedAt set).
    try {
      const open = await medicationRepository.findWithOpenAccessBarrier(patientId);
      if (open.length > 0) {
        const items = open.map((m) => {
          const reason = isMedicationAccessReason(m.accessBarrierReason)
            ? MEDICATION_ACCESS_REASON_LABELS[m.accessBarrierReason][language]
            : null;
          if (reason) return `${m.medicationName} (${reason})`;
          return language === 'es'
            ? `${m.medicationName} (se estaba acabando / resurtido pedido)`
            : `${m.medicationName} (was running low / refill requested)`;
        });
        topicDetails.meds =
          language === 'es'
            ? `medicamentos — VERIFICAR PRIMERO: en la última llamada se pidió al equipo de cuidado resolver ${items.join(', ')}. Pregunta si ya le llegó; si sí, registra log_medication_adherence con refillReceived=true; si no, dilo con honestidad, vuelve a registrarlo con el motivo y avisa que el equipo sigue en ello. Nunca le digas que llame a la farmacia. Después, la pregunta breve de adherencia de siempre.`
            : `medications — VERIFY FIRST: last call the care team was asked to sort out ${items.join(', ')}. Ask whether it has reached them; if yes, log log_medication_adherence with refillReceived=true; if not, say so honestly, log it again with the reason, and tell them the team is still on it. Never tell them to call the pharmacy. Then the usual brief adherence question.`;
      }
    } catch {
      // Non-fatal — agenda falls back to the generic medications label.
    }

    // Name the soonest real appointment instead of asking generically. Dark
    // behind FEATURE_APPOINTMENTS_CONTEXT: flag off → no query, no agenda diff.
    if (isFeatureEnabled('FEATURE_APPOINTMENTS_CONTEXT')) {
      try {
        const upcoming = await loadUpcomingAppointments(patientId);
        const soonest = upcoming[0];
        if (soonest) {
          const when = soonest.date.toLocaleString('en-US', {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          });
          topicDetails.appointments = `${soonest.label} — ${when}${
            soonest.confirmed ? ' (confirmed)' : ' (needs confirming)'
          }`;
        }
      } catch {
        // Non-fatal — agenda falls back to the generic appointment label.
      }
    }
  }

  return createDefaultCallAgenda(preResolved, topicDetails);
}

export function buildAgendaPromptBlock(
  agenda: CallAgenda,
  language: 'en' | 'es' = 'en',
  options: { ed?: boolean } = {}
): string {
  const pending = agenda.orderedTopics.filter(
    (topic) => !isTopicResolved(agenda.topicStatuses[topic])
  );

  if (pending.length === 0) {
    return language === 'es'
      ? '=== AGENDA DE LLAMADA ===\nTodos los temas principales ya están cubiertos. Enfócate en cierre o preocupaciones nuevas.'
      : '=== CALL AGENDA ===\nAll core topics are already covered. Focus on wrap-up or any new concerns.';
  }

  const labels: Record<CallTopic, { en: string; es: string }> = {
    symptoms: {
      en: 'new concerns / symptoms (open question first)',
      es: 'preocupaciones nuevas / síntomas (pregunta abierta primero)',
    },
    weight: {
      en: 'weight changes (if not weighing, motivate daily weigh-ins and tracking)',
      es: 'cambios de peso (si no se pesa, motivar pesaje diario y registro)',
    },
    meds: {
      en: 'medications (refills, side effects, has everything)',
      es: 'medicamentos (resurtidos, efectos secundarios, tiene todo)',
    },
    appointments: {
      en: 'follow-up appointment (when, where, how to get there)',
      es: 'cita de seguimiento (cuándo, dónde, cómo llegar)',
    },
    fluids_salt: { en: 'fluid and salt intake', es: 'líquidos y sal' },
    education: { en: 'when to call the doctor', es: 'cuándo llamar al médico' },
  };

  // A pre-resolved detail (e.g. the actual upcoming appointment) replaces the
  // generic label so Heather references what she already knows.
  const stillNeeded = pending
    .map((topic) => `- ${agenda.topicDetails?.[topic] ?? labels[topic][language]}`)
    .join('\n');

  // ED calls have no weight or fluid and salt topic (ed-call-agenda.ts), and
  // their own order: symptoms, then medicines, then the follow-up plan.
  if (options.ed) {
    return language === 'es'
      ? `=== AGENDA DE LLAMADA (priorizar en este orden) ===\n${stillNeeded}\n\nMarca cada tema con mark_checklist_topic cuando esté cubierto, omitido o no aplique. Primero los síntomas, luego los medicamentos y después el plan de seguimiento.`
      : `=== CALL AGENDA (prioritize in this order) ===\n${stillNeeded}\n\nMark each topic with mark_checklist_topic when covered, skipped, or not applicable. Symptoms first, then medicines, then the follow-up plan.`;
  }
  return language === 'es'
    ? `=== AGENDA DE LLAMADA (priorizar en este orden) ===\n${stillNeeded}\n\nMarca cada tema con mark_checklist_topic cuando esté cubierto, omitido o no aplique. Peso antes que medicamentos; pregunta por la cita de seguimiento al final, después de líquidos y sal.`
    : `=== CALL AGENDA (prioritize in this order) ===\n${stillNeeded}\n\nMark each topic with mark_checklist_topic when covered, skipped, or not applicable. Weight before medications; ask about the follow-up appointment last, after fluids and salt.`;
}

/**
 * Per-turn agenda steer for the realtime-auto (phone) pipeline, which has no
 * phase machine: one prompt, re-rendered every turn with this lead.
 *
 * It used to be the bare status map (`{}` until something was marked), which
 * never NAMES a pending topic — so nothing told Heather the follow-up
 * appointment was still owed. She summarized, said goodbye, and only the
 * end_conversation gate ("Still to cover: appointments") surfaced it, after the
 * farewell. Listing what is left, in order, puts the appointment ask right
 * after fluids/salt and before the close.
 */
export function buildAgendaCoverageLead(
  ctx: Pick<StageAdvancementContext, 'agenda' | 'topicStatuses' | 'patientStable'>,
  options: { includeRemainingOrder?: boolean; exploreFirst?: boolean } = {}
): string {
  const lines = [
    'Agenda coverage state (use conversationally; do not mention this to the patient):',
    JSON.stringify(ctx.topicStatuses),
  ];

  if (options.includeRemainingOrder ?? true) {
    const remaining = DEFAULT_TOPIC_ORDER.filter((topic) =>
      topic === 'symptoms'
        ? !symptomsAddressed(ctx.topicStatuses, ctx.patientStable)
        : !isTopicResolved(ctx.topicStatuses[topic])
    );
    if (remaining.length > 0) {
      lines.push(`Still to cover, in this order: ${remaining.join(', ')}.`);
      if (remaining.includes('appointments')) {
        lines.push(
          remaining.length === 1
            ? 'The follow-up appointment is the only topic left: ask about it NOW, before you invite final questions, summarize, or say goodbye.'
            : 'The follow-up appointment comes right after fluids and salt — before you invite final questions, summarize, or say goodbye. Never leave it for after the farewell.'
        );
      }
    }
  }

  // ED calls (Oct 15, 2026): a symptom or worry the patient just raised is
  // explored before the agenda moves on ("I'm not feeling well" got skipped).
  lines.push(
    options.exploreFirst
      ? 'If they just told you something you do not understand yet, ask about it first; otherwise continue with the next needed topic conversationally.'
      : 'Continue with the next needed topic conversationally.'
  );
  return lines.join('\n');
}

export function applyMarkChecklistTopic(
  topicStatuses: TopicStatusMap,
  patientStable: boolean,
  args: { topic: CallTopic; status: MarkChecklistTopicStatus; note?: string }
): { topicStatuses: TopicStatusMap; patientStable: boolean } {
  const nextStatuses = { ...topicStatuses };

  if (args.status === 'patient_stable' && args.topic === 'symptoms') {
    return {
      topicStatuses: mergeTopicStatuses(nextStatuses, { symptoms: 'covered' }),
      patientStable: true,
    };
  }

  if (args.status === 'patient_stable') {
    return {
      topicStatuses: mergeTopicStatuses(nextStatuses, { [args.topic]: 'covered' }),
      patientStable: true,
    };
  }

  nextStatuses[args.topic] = args.status;
  return { topicStatuses: nextStatuses, patientStable };
}

export function applyToolCallTopicUpdate(
  topicStatuses: TopicStatusMap,
  patientStable: boolean,
  functionName: string,
  toolArgs?: Record<string, unknown>
): { topicStatuses: TopicStatusMap; patientStable: boolean } {
  switch (functionName) {
    // 2.3 (2026-08-20): a recorded non-escalating symptom covers the symptoms
    // topic. A new or unchanged symptom means the patient is not symptom-free,
    // so the stable fast-path is off; improving/resolved leaves stability alone.
    case 'log_symptom_report': {
      const trajectory = typeof toolArgs?.trajectory === 'string' ? toolArgs.trajectory : '';
      const active = trajectory === 'new' || trajectory === 'unchanged';
      return {
        topicStatuses: mergeTopicStatuses(topicStatuses, { symptoms: 'covered' }),
        patientStable: active ? false : patientStable,
      };
    }
    case 'log_daily_weight':
    case 'log_weight':
      return {
        topicStatuses: mergeTopicStatuses(topicStatuses, { weight: 'covered' }),
        patientStable,
      };
    case 'log_medication_adherence':
      return {
        topicStatuses: mergeTopicStatuses(topicStatuses, { meds: 'covered' }),
        patientStable,
      };
    case 'create_escalation':
      return {
        topicStatuses: mergeTopicStatuses(topicStatuses, { symptoms: 'covered' }),
        patientStable: false,
      };
    // Recording the follow-up status/availability (the appointment loop) or
    // booking/amending the visit IS covering the appointments topic. Without the
    // loop-tool cases here, Heather would record the status but the topic would
    // stay pending under the wrap-up gate, so she would re-ask and re-record in a
    // loop. `appointments` otherwise has no auto-resolution path but
    // mark_checklist_topic.
    case 'record_followup_appointment_status':
    case 'record_appointment_availability':
    case 'create_scheduled_appointment':
    case 'update_appointment':
      return {
        topicStatuses: mergeTopicStatuses(topicStatuses, { appointments: 'covered' }),
        patientStable,
      };
    default:
      return { topicStatuses, patientStable };
  }
}

function allRequiredTopicsResolved(topicStatuses: TopicStatusMap): boolean {
  return REQUIRED_TOPICS.every((topic) => isTopicResolved(topicStatuses[topic]));
}

/**
 * Required protocol topics not yet resolved (covered / skipped / not_applicable).
 * Symptoms count as addressed under the patient_stable fast-path. Empty list =
 * the check-in has covered everything required and may wrap up. Used by the
 * end_conversation hard gate so a yellow/urgent finding cannot cut the visit
 * short and Heather cannot skip a protocol topic before wrap-up.
 */
export function unresolvedRequiredTopics(
  topicStatuses: TopicStatusMap,
  patientStable = false
): CallTopic[] {
  return REQUIRED_TOPICS.filter((topic) =>
    topic === 'symptoms'
      ? !symptomsAddressed(topicStatuses, patientStable)
      : !isTopicResolved(topicStatuses[topic])
  );
}

function symptomsAddressed(topicStatuses: TopicStatusMap, patientStable: boolean): boolean {
  return patientStable || isTopicResolved(topicStatuses.symptoms);
}

function weightResolved(topicStatuses: TopicStatusMap): boolean {
  return isTopicResolved(topicStatuses.weight);
}

function medsResolved(topicStatuses: TopicStatusMap): boolean {
  return isTopicResolved(topicStatuses.meds);
}

/**
 * Whether Heather may advance INTO wrap_up. When requireAppointmentsBeforeWrapUp
 * is set (FEATURE_APPOINTMENT_LOOP), she is held in the check-in body until the
 * `appointments` topic is resolved — asked as the last beat after fluids/salt —
 * so the follow-up ask never lands after the goodbye. This only holds the phase
 * transition; end_conversation is never gated on it.
 */
function canEnterWrapUp(ctx: StageAdvancementContext): boolean {
  if (!ctx.requireAppointmentsBeforeWrapUp) return true;
  return isTopicResolved(ctx.topicStatuses.appointments);
}

/**
 * Upper bound on holding the behavioral phase for unresolved body topics. Past
 * it the old turn-count rule applies again, so a model that never marks a topic
 * can still reach a phase that is allowed to close the call.
 */
const BEHAVIORAL_HOLD_MAX_USER_TURNS = 14;

/** Every topic the behavioral phase owns is settled: meds → fluids/salt → appointment. */
function behavioralBodyResolved(ctx: StageAdvancementContext): boolean {
  return (
    medsResolved(ctx.topicStatuses) &&
    isTopicResolved(ctx.topicStatuses.fluids_salt) &&
    canEnterWrapUp(ctx)
  );
}

export function getStageAdvancementReason(
  currentPhase: VoiceConversationPhase,
  ctx: StageAdvancementContext,
  nextPhase: VoiceConversationPhase | undefined
): string | undefined {
  if (!nextPhase) return undefined;

  if (ctx.patientStable && nextPhase === 'wrap_up') {
    if (currentPhase === 'assessment') {
      return 'patient_stable_skip_to_wrap_up';
    }
    if (currentPhase === 'coaching') {
      return 'coaching_complete_with_encouragement';
    }
  }

  switch (currentPhase) {
    case 'greeting':
      return 'user_turn_threshold';
    case 'assessment':
      return nextPhase === 'wrap_up'
        ? 'patient_stable_skip_to_wrap_up'
        : 'symptoms_and_weight_resolved';
    case 'behavioral':
      return 'turn_threshold';
    case 'coaching':
      return 'coaching_complete_or_turn_threshold';
    default:
      return 'phase_advance';
  }
}

/**
 * Determine the next conversation stage based on checklist progress, patient
 * stability, and minimum turn floors.
 */
export function getAdaptiveNextStage(
  currentPhase: VoiceConversationPhase,
  ctx: StageAdvancementContext
): VoiceConversationPhase | undefined {
  if (ctx.escalationDetected) return undefined;

  const { userTurns, topicStatuses, patientStable } = ctx;

  switch (currentPhase) {
    case 'greeting':
      // WCM compliance: never advance into the PHI-bearing assessment phase
      // until the caller's identity is verified, regardless of turn counts.
      if (!ctx.identityVerified) return undefined;
      // Require the opening + a patient answer to "good time?" — not just "hello" (caller-first).
      return userTurns >= 1 && ctx.assistantTurns >= 2 ? 'assessment' : undefined;

    case 'assessment': {
      if (userTurns < 2) return undefined;
      if (!symptomsAddressed(topicStatuses, patientStable)) return undefined;
      if (!weightResolved(topicStatuses)) return undefined;
      // Meds + fluids + appointments now live in behavioral (after weight), so
      // even stable patients continue there unless every required topic is done
      // and the appointment ask (if gated) has happened.
      if (patientStable && allRequiredTopicsResolved(topicStatuses) && canEnterWrapUp(ctx)) {
        return 'wrap_up';
      }
      return 'behavioral';
    }

    case 'behavioral': {
      if (patientStable && allRequiredTopicsResolved(topicStatuses) && canEnterWrapUp(ctx)) {
        return 'wrap_up';
      }

      // Meds, fluids/salt and the appointment ask exist ONLY in the behavioral
      // prompt and tool set — coaching has neither the steps nor
      // mark_checklist_topic / the appointment tools. Leaving on turn count alone
      // (userTurns is call-wide, so usually already >= 4 on entry) stranded
      // fluids and the appointment: Heather coached, summarized, and the
      // appointment only surfaced via the end_conversation gate, after the
      // goodbye. Bounded, because only coaching/wrap_up may end the call.
      if (!behavioralBodyResolved(ctx) && userTurns < BEHAVIORAL_HOLD_MAX_USER_TURNS) {
        return undefined;
      }

      if (userTurns >= 4 || (patientStable && medsResolved(topicStatuses))) {
        return 'coaching';
      }
      return undefined;
    }

    case 'coaching': {
      if (!allRequiredTopicsResolved(topicStatuses) || !canEnterWrapUp(ctx)) {
        return undefined;
      }
      if (patientStable) {
        return 'wrap_up';
      }
      return userTurns >= 6 ? 'wrap_up' : undefined;
    }

    case 'wrap_up':
      return undefined;
  }
}

export function buildStageAdvancementContext(options: {
  userTurns: number;
  assistantTurns?: number;
  escalationDetected: boolean;
  agenda: CallAgenda;
  topicStatuses: TopicStatusMap;
  patientStable: boolean;
  toolsCalled: Iterable<string>;
  identityVerified?: boolean;
  requireAppointmentsBeforeWrapUp?: boolean;
}): StageAdvancementContext {
  return {
    userTurns: options.userTurns,
    assistantTurns: options.assistantTurns ?? 0,
    escalationDetected: options.escalationDetected,
    agenda: options.agenda,
    topicStatuses: { ...options.agenda.topicStatuses, ...options.topicStatuses },
    patientStable: options.patientStable,
    toolsCalled: new Set(options.toolsCalled),
    // Default true so paths that don't run the identity gate keep their existing
    // greeting→assessment behavior; the gate explicitly passes false until verified.
    identityVerified: options.identityVerified ?? true,
    // On by default so the appointment ask is always held in the call body
    // (asked after fluids/salt, before the close); callers may override.
    requireAppointmentsBeforeWrapUp: options.requireAppointmentsBeforeWrapUp ?? true,
  };
}
