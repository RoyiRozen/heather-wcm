/**
 * The orange tier (CTP #3 Block 4.2, 2026-09-01).
 *
 * Dr. Jawad designed this on the Aug 21 call, and the design is a gap in the
 * existing ladder: "weight gain plus no water pill means you're on the wrong
 * track... doesn't mean call 911 right now... within an hour, talk to a
 * doctor... it just has to be an MD." Not Jeanette and Kay — who are a consult,
 * not the drivers — and not the research team.
 *
 * So orange is: a physician, within the hour, with the care managers informed
 * and a recheck already on the calendar. It exists because yellow ("your care
 * team will follow up") is too slow for a decompensating patient and red
 * ("hang up and call 9-1-1") sends an ambulance to a house that does not need
 * one. Dr. Jawad again: "we don't want an ambulance to pull up at their house."
 *
 * SAFETY POSTURE, and the reason so much of this file is refusals:
 *
 * - Orange CANNOT be activated for an org with no on-call physician number.
 *   A tier whose whole promise is "a doctor calls you today" must not fire into
 *   the void, so `canActivateOrange` is checked before anything is sent.
 * - The patient is told a doctor will call AND is given the 911 conditions
 *   anyway. Orange narrows the path; it never removes the emergency exit.
 * - No PHI in the outbound page. It carries a link, not a name or a symptom —
 *   an SMS to a physician's personal phone is not a secure channel.
 * - The program response (recheck + tier move) runs regardless of whether
 *   anyone acknowledges. The patient's care does not wait on a human tapping a
 *   link.
 *
 * Pure — the caller sends, schedules, and persists.
 */

export const ORANGE_TIER = 'orange' as const;

/** systemSettings keys, following the escalation_destination_label pattern. */
export function oncallPhysicianPhoneKey(orgId: string): string {
  return `oncall_physician_phone:${orgId}`;
}
export function oncallBackupPhoneKey(orgId: string): string {
  return `oncall_backup_phone:${orgId}`;
}
export function oncallDisplayNameKey(orgId: string): string {
  return `oncall_display_name:${orgId}`;
}

export interface OncallConfig {
  physicianPhone: string | null;
  backupPhone: string | null;
  displayName: string | null;
}

export interface OrangeActivationCheck {
  canActivate: boolean;
  reason: string;
}

/**
 * May this org use the orange tier at all?
 *
 * The refusal is the feature. Orange promises a physician within the hour; an
 * org with no number configured cannot keep that promise, and a tier that
 * silently degrades to "nobody was told" is worse than not having the tier.
 */
export function canActivateOrange(config: OncallConfig): OrangeActivationCheck {
  if (!config.physicianPhone || !config.physicianPhone.trim()) {
    return {
      canActivate: false,
      reason:
        'Orange tier needs an on-call physician number for this organization. Set it in Admin → Organization settings before turning the tier on.',
    };
  }
  return { canActivate: true, reason: '' };
}

export const DEFAULT_ORANGE_ACK_TIMEOUT_MIN = 30;

export function getOrangeAckTimeoutMinutes(): number {
  const raw = Number.parseInt(process.env.ORANGE_TIER_ACK_TIMEOUT_MIN || '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ORANGE_ACK_TIMEOUT_MIN;
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isOrangeTierEnabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.FEATURE_ORANGE_TIER || '').trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

/**
 * Words that must never appear in an outbound page. An SMS to a physician's
 * personal phone crosses carriers and sits on a lock screen; it carries a link
 * and nothing else. Pinned by test.
 */
export const PAGE_FORBIDDEN_CONTENT = [
  'weight',
  'breathing',
  'chest',
  'blood',
  'medication',
  'diuretic',
  'symptom',
] as const;

/**
 * The page body. Deliberately almost empty: who it is from, that it is orange,
 * and where to look. Everything clinical is behind the link.
 */
export function buildOrangePageBody(input: { orgLabel: string; ackUrl: string }): string {
  return `Orange alert, ${input.orgLabel}. Open: ${input.ackUrl}`;
}

/** The spoken fallback, if nobody acknowledged. Also PHI-free, also no name. */
export function buildOrangeVoiceMessage(orgLabel: string): string {
  return `This is MedComm Heather with an orange alert for a ${orgLabel} patient. Please open the dashboard.`;
}

export type OrangeDispatchStep =
  | { kind: 'sms_physician'; to: string; body: string }
  | { kind: 'sms_care_team'; body: string }
  | { kind: 'voice_physician'; to: string; message: string }
  | { kind: 'voice_backup'; to: string; message: string };

/**
 * The dispatch ladder, in order.
 *
 * Returned as a plan rather than executed here so the order itself is testable
 * and the caller owns the sending. The voice steps are only reached when no
 * acknowledgment arrived within the timeout.
 */
export function buildOrangeDispatchPlan(input: {
  config: OncallConfig;
  orgLabel: string;
  ackUrl: string;
  acknowledged: boolean;
  minutesSincePage: number;
  ackTimeoutMinutes?: number;
}): OrangeDispatchStep[] {
  const check = canActivateOrange(input.config);
  if (!check.canActivate) return [];

  const timeout = input.ackTimeoutMinutes ?? getOrangeAckTimeoutMinutes();
  const body = buildOrangePageBody({ orgLabel: input.orgLabel, ackUrl: input.ackUrl });
  const steps: OrangeDispatchStep[] = [
    { kind: 'sms_physician', to: input.config.physicianPhone!, body },
    // The care managers are told, but they are not the ones being asked to act
    // — Kay: "we're a consult, we're not the main drivers."
    { kind: 'sms_care_team', body },
  ];

  // An acknowledgment stops the ladder cold. That is the whole point of the
  // link: one tap and the physician is not phoned at home.
  if (input.acknowledged || input.minutesSincePage < timeout) return steps;

  steps.push({
    kind: 'voice_physician',
    to: input.config.physicianPhone!,
    message: buildOrangeVoiceMessage(input.orgLabel),
  });
  if (input.config.backupPhone?.trim()) {
    steps.push({
      kind: 'voice_backup',
      to: input.config.backupPhone.trim(),
      message: buildOrangeVoiceMessage(input.orgLabel),
    });
  }
  return steps;
}

// ---------------------------------------------------------------------------
// What the patient hears
// ---------------------------------------------------------------------------

/**
 * Orange narrows the path to care; it never removes the emergency exit. The
 * 911 conditions are stated on the same breath as "a doctor will call you",
 * because a patient who deteriorates in the next hour must not be waiting
 * politely for a callback.
 *
 * No staff names — Block 1.2's rule holds here too.
 */
export function buildOrangePatientMessage(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return 'Un médico de su equipo de atención le va a llamar hoy por esto. Si le cuesta mucho más respirar, si tiene dolor en el pecho o si se desmaya, llame al nueve-uno-uno.';
  }
  return 'A doctor from your care team will call you today about this. If your breathing gets much worse, or you have chest pain, or you faint, call nine-one-one.';
}

// ---------------------------------------------------------------------------
// The program response — runs whether or not a human acknowledges
// ---------------------------------------------------------------------------

export interface OrangeProgramResponse {
  /** Same-day recheck, 4-6h out. */
  recheckAt: Date;
  /** Next-morning check. */
  nextMorningAt: Date;
  /** Move the patient to the high-cadence tier, conviction 1.0. */
  moveToHighTier: true;
  reason: string;
}

export function buildOrangeProgramResponse(now: Date, morningHour = 9): OrangeProgramResponse {
  const recheckAt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
  const nextMorningAt = new Date(now);
  nextMorningAt.setDate(nextMorningAt.getDate() + 1);
  nextMorningAt.setHours(morningHour, 0, 0, 0);
  return {
    recheckAt,
    nextMorningAt,
    moveToHighTier: true,
    reason: 'orange tier: physician contacted, recheck scheduled',
  };
}
