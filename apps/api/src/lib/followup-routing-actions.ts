import { createLogger } from '../../../../packages/common/src/logger';
import type {
  FollowupRequirement,
  NewPendingItem,
  Patient,
} from '../../../../packages/storage/src/db';
import { coordinatorAppointmentRequestRepository } from '../../../../packages/storage/src/repositories/coordinator-appointment-request-repository';
import { followupDestinationRepository } from '../../../../packages/storage/src/repositories/followup-destination-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { isOutreachOnHold } from '../../../../packages/storage/src/lib/outreach-hold';
import { assertAutomatedContactAllowed } from '../../../../packages/storage/src/lib/outbound-dial-target';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import type { RoutingDecision } from '../../../../packages/triage/src/followup-routing';
import {
  logHeatherAction,
  logHeatherHandoff,
} from '../../../../packages/triage/src/heather-action-sites';
import { isFeatureEnabled } from './feature-flags';

const logger = createLogger('followup-routing-actions');

type RoutingContext = {
  patient: Patient;
  now?: Date;
  payerClass?: string;
  coverageStatus?: string;
};

type SmsDestination = {
  label: string;
  phone?: string | null;
  address?: string | null;
  availabilityHours?: Record<string, unknown> | null;
};

function readableHours(hours: Record<string, unknown> | null | undefined): string {
  if (!hours || Object.keys(hours).length === 0) return 'not listed';
  return Object.entries(hours)
    .map(([day, value]) => {
      const rendered =
        typeof value === 'string'
          ? value
          : Array.isArray(value)
            ? value.join(', ')
            : JSON.stringify(value);
      return `${day}: ${rendered}`;
    })
    .join('; ');
}

function primarySmsBody(language: Patient['language'], destination: SmsDestination): string {
  const label = destination.label || 'Follow-up office';
  const phone = destination.phone || 'not listed';
  const address = destination.address || 'not listed';
  const hours = readableHours(destination.availabilityHours);
  if (language === 'es') {
    return `Información para su seguimiento: ${label}. Teléfono: ${phone}. Dirección: ${address}. Horario: ${hours}.`;
  }
  return `Your follow-up information: ${label}. Phone: ${phone}. Address: ${address}. Hours: ${hours}.`;
}

function resourcesSmsBody(
  language: Patient['language'],
  destinations: Array<Pick<SmsDestination, 'label' | 'phone'>>
): string {
  const resources = destinations
    .map((destination) => `${destination.label}: ${destination.phone || 'not listed'}`)
    .join('; ');
  return language === 'es'
    ? `Recursos adicionales para su seguimiento: ${resources}.`
    : `Additional follow-up resources: ${resources}.`;
}

/**
 * What this text was: the primary destination details for one requirement, or
 * the secondary resource list. Only used to phrase the action-ledger summary —
 * the SMS itself is unchanged.
 */
type RoutingSmsKind = 'destination_details' | 'secondary_resources';

async function sendPatientSms(
  patient: Patient,
  body: string,
  now: Date,
  ledger?: { kind: RoutingSmsKind; requirementId: string; requirementLabel: string }
): Promise<boolean> {
  if (patient.optOutAt || (await isOutreachOnHold())) return false;

  // Demo-org dial guard: for the `demo` org only DEMO_ALLOWED_PHONES numbers
  // may be texted. Reported through this function's existing "not sent" return.
  const demoGuard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patient.phone,
  });
  if (!demoGuard.allowed) {
    logger.warn('Follow-up routing text blocked by the demo dial guard', {
      patientId: patient.id,
      reason: demoGuard.reason,
    });
    return false;
  }

  // heather-action: texted (kind='texted', ref_type='followup_requirement')
  await createSMSClient().sendSMSWithRetry({ to: patient.phone, body });
  await messageRepository
    .create({
      patientId: patient.id,
      direction: 'outbound',
      content: body,
      channel: 'sms',
      createdAt: now,
    })
    .catch((error) =>
      logger.error('Failed to persist follow-up routing text', error, {
        patientId: patient.id,
      })
    );

  // Action ledger (lane-gated, best-effort, never throws): the text landed, so
  // the verb is recorded. The summary names the requirement and the kind of
  // information sent — never the destination phone number, which the writer
  // refuses as PHI-shaped free text.
  if (ledger) {
    await logHeatherAction({
      patientId: patient.id,
      at: now,
      kind: 'texted',
      summary:
        ledger.kind === 'destination_details'
          ? `Texted the follow-up office details for ${ledger.requirementLabel}.`
          : `Texted additional follow-up resources for ${ledger.requirementLabel}.`,
      refType: 'followup_requirement',
      refId: ledger.requirementId,
      outcome: 'done',
      verification: 'sms sent and recorded in the patient message log',
    });
  }
  return true;
}

async function createCareTeamTask(
  requirement: FollowupRequirement,
  patient: Patient,
  basis: string[],
  preferredDescription?: string,
  payerClass?: string | null
): Promise<void> {
  const marker = `(req:${requirement.id})`;
  const existing = await pendingItemRepository.findByPatientIdAndType(patient.id, 'appointment');
  if (
    existing.some(
      (item) =>
        (item.status === 'pending' || item.status === 'overdue') &&
        item.description.includes(marker)
    )
  ) {
    return;
  }

  const requirementLabel = [requirement.requirementType, requirement.specialty]
    .filter(Boolean)
    .join(' / ');
  const explanation =
    preferredDescription?.replace(/^\[Follow-up\]\s*/i, '').trim() ||
    basis.at(-1) ||
    'needs care-team routing';

  // heather-action: handoff (kind='handoff', reason from EXCEPTION_REASONS: 'no_destination_configured' or 'coverage_conflict', ref_type='pending_item')
  const item = await pendingItemRepository.create({
    patientId: patient.id,
    itemType: 'appointment',
    description: `[Follow-up] ${requirementLabel} needs routing: ${explanation} ${marker}`,
    status: 'pending',
    source: 'system' as NewPendingItem['source'],
    resolutionOwner: 'care_team',
    requiresPatientAction: false,
  });

  // ONE exception row per care-team task, linked to the item that already
  // exists. The ED re-check is the one follow-up Heather never routes herself
  // (routing rule 1), so it carries its own reason; everything else that lands
  // in this branch got here because no destination matched.
  const reason =
    requirement.requirementType === 'ed_recheck' ? 'ed_recheck_required' : 'no_destination_configured';
  // Routing runs post-call, with no transcript in scope: the patient was not
  // told a human would follow up, so promisedToPatientAt stays null and the
  // queue shows "patient not yet told".
  await logHeatherHandoff({
    patientId: patient.id,
    reason,
    summary: `Follow-up routing for ${requirementLabel} needs the care team: ${explanation}.`,
    refType: 'pending_item',
    refId: item.id,
    vars: {
      payerClass: payerClass ?? undefined,
      specialty: requirement.specialty ?? requirement.requirementType,
      requirement: requirementLabel,
    },
  });
}

export async function applyRoutingDecision(
  requirement: FollowupRequirement,
  decision: RoutingDecision,
  ctx: RoutingContext
): Promise<void> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return;
  if (requirement.routedAt) {
    logger.debug('Skipping already-routed follow-up requirement', {
      requirementId: requirement.id,
      routedAt: requirement.routedAt.toISOString(),
    });
    return;
  }

  const now = ctx.now ?? new Date();
  const basis = [...decision.basis];
  let coordinatorRequestId: string | null = null;
  const requirementLabel =
    [requirement.requirementType, requirement.specialty].filter(Boolean).join(' / ') ||
    'the follow-up';

  if (decision.action === 'coordinator_call') {
    if (
      !isFeatureEnabled('FEATURE_APPOINTMENT_LOOP') ||
      !isFeatureEnabled('FEATURE_COORDINATOR_BOOKING')
    ) {
      basis.push('degraded to care_team_task: coordinator booking flags off');
      await createCareTeamTask(
        requirement,
        ctx.patient,
        basis,
        decision.careTeamTaskDescription,
        ctx.payerClass
      );
    } else {
      const activeRequest = await coordinatorAppointmentRequestRepository.findActiveForPatient(
        ctx.patient.id
      );
      const availability = activeRequest?.availability?.trim() || null;
      const request = await coordinatorAppointmentRequestRepository.create({
        patientId: ctx.patient.id,
        destinationId: decision.destinationId ?? null,
        destinationPhone: decision.phone ?? null,
        requirementId: requirement.id,
        coordinatorPhone: decision.phone ?? ctx.patient.coordinatorPhone ?? null,
        availability,
        status: availability ? 'awaiting_call' : 'awaiting_availability',
      });
      coordinatorRequestId = request.id;
      // Persist the link on the requirement's own column NOW, before any
      // booking exists, so findByCoordinatorRequestId resolves when the
      // coordinator call reports its outcome. attachCoordinatorRequest never
      // touches bookedBy — the requirement stays unbooked until it is booked.
      await followupRequirementRepository
        .attachCoordinatorRequest(requirement.id, request.id)
        .catch((error) =>
          logger.error('Failed to link coordinator request to follow-up requirement', error, {
            requirementId: requirement.id,
            coordinatorRequestId: request.id,
          })
        );
      // heather-action: routed (kind='routed', ref_type='followup_requirement')
      await logHeatherAction({
        patientId: ctx.patient.id,
        at: now,
        kind: 'routed',
        summary: `Routed ${requirementLabel} to ${decision.destinationLabel ?? 'the follow-up office'} for a scheduling call. Basis: ${basis.join(' ')}`,
        refType: 'followup_requirement',
        refId: requirement.id,
        outcome: 'pending_verification',
        verification: 'coordinator scheduling call requested',
      });
    }
  } else if (decision.action === 'patient_calls' || decision.action === 'info_sms') {
    const destination = decision.destinationId
      ? await followupDestinationRepository.getById(decision.destinationId)
      : undefined;
    const sent = await sendPatientSms(
      ctx.patient,
      primarySmsBody(ctx.patient.language, {
        label: destination?.label ?? decision.destinationLabel ?? 'Follow-up office',
        phone: destination?.phone ?? decision.phone ?? null,
        address: destination?.address ?? null,
        availabilityHours: destination?.availabilityHours ?? null,
      }),
      now,
      { kind: 'destination_details', requirementId: requirement.id, requirementLabel }
    );
    // heather-action: routed (kind='routed', ref_type='followup_requirement')
    await logHeatherAction({
      patientId: ctx.patient.id,
      at: now,
      kind: 'routed',
      summary: `Routed ${requirementLabel} to ${destination?.label ?? decision.destinationLabel ?? 'the follow-up office'}. Basis: ${basis.join(' ')}`,
      refType: 'followup_requirement',
      refId: requirement.id,
      outcome: sent ? 'done' : 'pending_verification',
      verification: sent
        ? 'destination details texted to the patient'
        : 'destination chosen; the details text was not sent',
    });
  } else {
    await createCareTeamTask(
      requirement,
      ctx.patient,
      basis,
      decision.careTeamTaskDescription,
      ctx.payerClass
    );
  }

  if (decision.secondary?.length) {
    const secondaryRows = await Promise.all(
      decision.secondary.map((secondary) =>
        followupDestinationRepository.getById(secondary.destinationId)
      )
    );
    const resources = secondaryRows
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .map((row) => ({ label: row.label, phone: row.phone }));
    if (resources.length > 0) {
      await sendPatientSms(ctx.patient, resourcesSmsBody(ctx.patient.language, resources), now, {
        kind: 'secondary_resources',
        requirementId: requirement.id,
        requirementLabel,
      });
    }
  }

  await followupRequirementRepository.setRouting(
    requirement.id,
    {
      destinationId: decision.destinationId ?? null,
      destinationLabel: decision.destinationLabel ?? null,
      action: decision.action,
      basis,
      payerClass: ctx.payerClass ?? null,
      coverageStatus: ctx.coverageStatus ?? null,
      routedAt: now,
      ...(coordinatorRequestId ? { coordinatorRequestId } : {}),
    },
    now
  );
}

/**
 * Availability arrived after routing already opened a request at a specific
 * destination. `awaiting_availability` is deliberately outside the repository's
 * "active" set, so without this the availability tool would open a SECOND
 * request and lose the routed destination. Returns whether it filled one.
 */
export async function fillAwaitingAvailability(
  patientId: string,
  availability: string
): Promise<boolean> {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return false;

  const request = await coordinatorAppointmentRequestRepository.findLatestForPatient(patientId);
  if (!request || request.status !== 'awaiting_availability') return false;

  await coordinatorAppointmentRequestRepository.update(request.id, {
    availability,
    status: 'awaiting_call',
  });
  return true;
}
