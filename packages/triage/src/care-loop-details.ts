/**
 * `care_loops.details`, typed per kind and validated with zod (pure).
 *
 * Every loop shares a common block (the open patient ask, patient reports,
 * the evidence log, display labels and the third-party phone to call); each
 * kind adds exactly one block of its own. Schemas are `.strict()` so a typo'd
 * or foreign key fails validation instead of silently riding along. Nothing
 * here may hold a result value, a member id, a DOB or free patient text:
 * `note` fields are template keys or short machine reasons.
 */
import { z } from 'zod';
import type { CareLoopKind } from '../../storage/src/schema';

const iso = z.string().min(10);
const shortText = z.string().max(200);

export const PATIENT_LOOP_UPDATES = [
  'has_medicine',
  'picked_up',
  'nurse_came',
  'equipment_arrived',
  'has_ride',
  'attended_visit',
  'doesnt_need',
] as const;
export type PatientLoopUpdate = (typeof PATIENT_LOOP_UPDATES)[number];

const askSchema = z
  .object({
    key: z.string().min(1).max(80),
    urgency: z.enum(['within_24h', 'next_contact']),
    askedAt: iso,
    answeredAt: iso.optional(),
  })
  .strict();

const reportSchema = z
  .object({ update: z.enum(PATIENT_LOOP_UPDATES), at: iso, channel: z.enum(['voice', 'sms', 'web']).optional() })
  .strict();

const evidenceSchema = z
  .object({
    source: z.enum(['ehr', 'payer', 'third_party_call', 'care_team', 'teach_back', 'patient_report']),
    key: z.string().min(1).max(80),
    at: iso,
    refType: z.string().max(40).optional(),
    refId: z.string().max(80).optional(),
    testMode: z.boolean().optional(),
    mock: z.boolean().optional(),
  })
  .strict();

const commonShape = {
  ask: askSchema.nullable().optional(),
  patientReports: z.array(reportSchema).optional(),
  evidence: z.array(evidenceSchema).optional(),
  /** Display labels for templates and the card: label, place, item, specialty. */
  labels: z.record(z.string(), shortText).optional(),
  /** Who Heather calls for this loop (E.164) and the role key it came from. */
  counterpartPhone: z.string().max(20).optional(),
  counterpartRole: z.string().max(40).optional(),
  lastSkipReason: z.string().max(80).optional(),
  /** Set when a blocking dependency (e.g. a prior auth) released this loop. */
  releasedAt: iso.optional(),
  /** Care-team waive/close note (from the dashboard; never shown to the patient). */
  careTeamNote: z.string().max(1000).optional(),
  /** EXCEPTION_REASONS value when the loop was handed off. */
  handoffReason: z.string().max(60).optional(),
  /** Proposal rows (heather_actions ids) this loop is waiting on. */
  proposalActionId: z.string().max(80).optional(),
  /**
   * The daily receipt text (C6.3) for this closed loop. `claimed` on the anchor
   * loop is the per-patient send claim (CAS on version); `sent` / `skipped`
   * mean it is never considered again.
   */
  receipt: z
    .object({
      at: iso,
      status: z.enum(['claimed', 'sent', 'skipped', 'failed']),
      reason: z.string().max(40).optional(),
      failures: z.number().int().min(0).max(10).optional(),
    })
    .strict()
    .nullable()
    .optional(),
};

const kindBlocks = {
  followup_visit: {
    visit: z
      .object({
        orderKind: z.string().max(30),
        code: z.string().max(40).optional(),
        specialty: z.string().max(60).optional(),
        schedulingMode: z.string().max(30).optional(),
        appointmentAt: iso.optional(),
        bookedAt: iso.optional(),
        attended: z.boolean().optional(),
        preExisting: z.boolean().optional(),
      })
      .strict(),
  },
  prescription_fill: {
    fill: z
      .object({
        change: z.enum(['new', 'changed', 'continued', 'stopped', 'unknown']),
        criticalStart: z.boolean(),
        rxnorm: z.string().max(20).optional(),
        status: z.enum(['unknown', 'ready', 'picked_up', 'barrier', 'not_received']).optional(),
        barrierKey: z.string().max(60).optional(),
      })
      .strict(),
  },
  prior_auth: {
    pa: z
      .object({
        status: z.enum(['not_submitted', 'awaiting_approval', 'submitted', 'pended', 'approved', 'partial', 'denied', 'error']),
        codeSystem: z.enum(['cpt', 'hcpcs']).optional(),
        code: z.string().max(20).optional(),
        expedited: z.boolean().optional(),
        trackingId: z.string().max(80).optional(),
        submittedAt: iso.optional(),
        decidedAt: iso.optional(),
        authorizationNumber: z.string().max(80).optional(),
        denialReasonText: z.string().max(300).optional(),
        inquiries: z.number().int().min(0).optional(),
        mockPayer: z.boolean().optional(),
      })
      .strict(),
  },
  referral_received: {
    referral: z
      .object({ received: z.boolean().optional(), firstSlotAt: iso.optional(), resendProposed: z.boolean().optional() })
      .strict(),
  },
  dme_delivery: {
    delivery: z
      .object({ deliveryDate: z.string().max(20).optional(), delivered: z.boolean().optional() })
      .strict(),
  },
  home_health_start: {
    homeHealth: z
      .object({ accepted: z.boolean().optional(), startOfCareDate: z.string().max(20).optional(), visitHappened: z.boolean().optional() })
      .strict(),
  },
  pending_result: {
    result: z
      .object({
        status: z.string().max(20),
        rereads: z.number().int().min(0).optional(),
        finalAt: iso.optional(),
        reviewedAt: iso.optional(),
      })
      .strict(),
  },
  records_to_pcp: {
    records: z
      .object({ received: z.boolean().optional(), sendProposed: z.boolean().optional(), foldedIntoBooking: z.boolean().optional() })
      .strict(),
  },
  coverage_active: {
    coverage: z
      .object({
        status: z.enum(['active', 'inactive', 'unavailable', 'unknown']).optional(),
        checkedAt: iso.optional(),
        testMode: z.boolean().optional(),
        planLabel: shortText.optional(),
      })
      .strict(),
  },
  transport: {
    ride: z
      .object({ pickupAt: iso.optional(), bookedAt: iso.optional(), benefitKnown: z.boolean().optional(), forLoopSpecKey: z.string().max(200).optional() })
      .strict(),
  },
  instructions_understood: {
    teachBack: z.object({ topics: z.array(z.string().max(60)).optional(), bestScore: z.number().min(0).max(3).optional() }).strict(),
  },
} as const satisfies Record<CareLoopKind, Record<string, z.ZodTypeAny>>;

const schemas = Object.fromEntries(
  (Object.keys(kindBlocks) as CareLoopKind[]).map((kind) => {
    const block = kindBlocks[kind] as Record<string, z.ZodTypeAny>;
    const optionalBlock = Object.fromEntries(Object.entries(block).map(([k, v]) => [k, v.optional()]));
    return [kind, z.object({ ...commonShape, ...optionalBlock }).strict()];
  })
) as unknown as Record<CareLoopKind, z.ZodTypeAny>;

export type LoopDetailsValidation = { ok: true; details: Record<string, unknown> } | { ok: false; issues: string[] };

export function validateLoopDetails(kind: CareLoopKind, details: unknown): LoopDetailsValidation {
  const schema = schemas[kind];
  if (!schema) return { ok: false, issues: [`unknown kind ${kind}`] };
  const result = schema.safeParse(details ?? {});
  if (result.success) return { ok: true, details: result.data as Record<string, unknown> };
  return { ok: false, issues: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) };
}

/** Shallow merge where a nested block (e.g. `pa`) is merged one level deep. */
export function mergeLoopDetails(current: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const prev = out[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && prev && typeof prev === 'object' && !Array.isArray(prev)) {
      out[key] = { ...(prev as Record<string, unknown>), ...(value as Record<string, unknown>) };
    } else if (value === undefined) {
      delete out[key];
    } else {
      out[key] = value;
    }
  }
  return out;
}
