import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { heatherActionRepository } from '../../../../packages/storage/src/repositories/heather-action-repository';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { loadResolutionLedger } from './resolution-ledger-loader';
import {
  computePathwayScoreboard,
  type PathwayMinuteStandard,
} from './pathway-scoreboard';

function loadMinuteStandards(): PathwayMinuteStandard[] {
  return JSON.parse(
    readFileSync(resolve(process.cwd(), 'config/minute-standards.json'), 'utf8')
  ) as PathwayMinuteStandard[];
}

function inWindow(value: Date, from: Date, to: Date): boolean {
  const time = value.getTime();
  return time >= from.getTime() && time <= to.getTime();
}

export async function loadPathwayScoreboard(params: {
  organizationId: string;
  presetKey?: string;
  weekStart: Date;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  const protocolRows = await patientProtocolRepository.listForBulkControls({
    organizationId: params.organizationId,
  });
  const activeRows = protocolRows.filter((row) => row.status === 'active');
  const detailed = await Promise.all(
    activeRows.map((row) => patientProtocolRepository.findWithTemplate(row.protocolId))
  );
  const pathwayProtocols = detailed.filter(
    (row): row is NonNullable<typeof row> =>
      Boolean(row) && (!params.presetKey || row!.template.presetKey === params.presetKey)
  );
  const pathwayPatientIds = new Set(pathwayProtocols.map((row) => row.patient.id));
  const startedThisWeekByPatient = new Map<
    string,
    (typeof pathwayProtocols)[number]
  >();
  for (const row of pathwayProtocols) {
    if (inWindow(new Date(row.protocol.startDate), params.weekStart, now)) {
      startedThisWeekByPatient.set(row.patient.id, row);
    }
  }

  const contactRows = await Promise.all(
    [...startedThisWeekByPatient.values()].map(async (row) => {
      const [calls, messages] = await Promise.all([
        callRecordRepository.findByPatientId(row.patient.id),
        messageRepository.findByPatientId(row.patient.id),
      ]);
      const startedAt = new Date(row.protocol.startDate);
      const firstDayEnd = new Date(startedAt.getTime() + 24 * 60 * 60 * 1000);
      const reachedCall = calls.some(
        (call) =>
          call.callStatus === 'completed' && inWindow(new Date(call.createdAt), startedAt, firstDayEnd)
      );
      const answeredSms = messages.some(
        (message) =>
          message.channel === 'sms' &&
          message.direction === 'inbound' &&
          inWindow(new Date(message.createdAt), startedAt, firstDayEnd)
      );
      return reachedCall || answeredSms;
    })
  );

  const [
    patientLedgers,
    escalations,
    openHandoffs,
    actionCounts,
    requirementGroups,
  ] = await Promise.all([
    Promise.all(
      [...pathwayPatientIds].map((patientId) =>
        loadResolutionLedger({
          organizationId: params.organizationId,
          from: params.weekStart,
          to: now,
          patientId,
          presetKey: params.presetKey,
        })
      )
    ),
    escalationRepository.findInPeriod({
      start: params.weekStart,
      end: now,
      organizationIds: [params.organizationId],
    }),
    heatherActionRepository.listOpenHandoffsForOrg(params.organizationId),
    heatherActionRepository.sumByKindForOrg(params.organizationId, params.weekStart, now),
    Promise.all(
      [...pathwayPatientIds].map((patientId) =>
        followupRequirementRepository.listForPatient(patientId)
      )
    ),
  ]);

  const pathwayEscalations = escalations.filter((row) => pathwayPatientIds.has(row.patientId));
  const requirementsDueThisWeek = requirementGroups
    .flat()
    .filter((row) => {
      if (!row.dueBy) return false;
      const due = new Date(`${row.dueBy}T00:00:00.000Z`);
      return inWindow(due, params.weekStart, now);
    });
  const actionRows = actionCounts.flatMap(({ kind, count }) =>
    Array.from({ length: count }, () => ({ kind }))
  );
  const resolvedAlone = patientLedgers.reduce(
    (total, ledger) => total + ledger.totals.resolvedAlone,
    0
  );
  const identified = patientLedgers.reduce(
    (total, ledger) => total + ledger.totals.identified,
    0
  );

  return computePathwayScoreboard({
    now,
    weekStart: params.weekStart,
    patientsOnPathway: pathwayPatientIds.size,
    needHumanToday: openHandoffs.filter((row) => pathwayPatientIds.has(row.patientId)).length,
    contactedWithin24h: {
      num: contactRows.filter(Boolean).length,
      den: startedThisWeekByPatient.size,
    },
    resolvedZeroTouch: {
      num: resolvedAlone,
      den: identified,
    },
    escalations: {
      emergency: pathwayEscalations.filter((row) => row.level === 'emergency').length,
      urgent: pathwayEscalations.filter((row) => row.level === 'urgent').length,
      moderate: pathwayEscalations.filter((row) => row.level === 'moderate').length,
      reviewed: pathwayEscalations.filter((row) => row.clinicallyWarranted !== null).length,
      clinicallyWarrantedTrueCount: pathwayEscalations.filter(
        (row) => row.clinicallyWarranted === true
      ).length,
    },
    followUpKept: {
      num: requirementsDueThisWeek.filter((row) => row.status === 'attended').length,
      den: requirementsDueThisWeek.length,
    },
    minuteStandards: loadMinuteStandards(),
    actionRows,
  });
}
