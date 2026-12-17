/**
 * End-of-protocol graduation handoff (doc 11 §3a graduation / PR-6).
 *
 * When an HF-cascade protocol completes, the care team receives a cumulative
 * handoff artifact: escalation history, weight trajectory, adherence pattern,
 * and open items — delivered as a durable dashboard notification addressed to
 * the clinician role (the care-team summary surface).
 *
 * Deterministic (no model call) and best-effort: failures are logged, never
 * thrown into the executor. Dark behind FEATURE_GRADUATION_HANDOFF.
 */

import { createLogger } from '../../common/src/logger';
import { dashboardNotificationRepository } from '../../storage/src/repositories/dashboard-notification-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { medicationRepository } from '../../storage/src/repositories/medication-repository';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { pendingItemRepository } from '../../storage/src/repositories/pending-item-repository';
import { weightLogRepository } from '../../storage/src/repositories/weight-log-repository';

const logger = createLogger('graduation-handoff');

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);
export function isGraduationHandoffEnabled(): boolean {
  return TRUE_FLAG_VALUES.has(
    (process.env.FEATURE_GRADUATION_HANDOFF || '').trim().toLowerCase()
  );
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * Build + deliver the handoff for a just-completed protocol. Call only on the
 * active→completed transition (the executor guards this) so one protocol
 * produces exactly one artifact.
 */
export async function generateGraduationHandoff(patientProtocolId: string): Promise<void> {
  if (!isGraduationHandoffEnabled()) return;
  try {
    const protocolData = await patientProtocolRepository.findWithTemplate(patientProtocolId);
    if (!protocolData) return;
    const { protocol, template } = protocolData;

    // Scope to the HF cascade program — other protocols keep their existing
    // completion behavior.
    const hfCascade = (
      template.escalationRules as { hfCascade?: { tier?: string; graduationDay?: number } } | null
    )?.hfCascade;
    if (!hfCascade) return;

    const startDate = new Date(protocol.startDate);
    const [patient, escalations, weights, medications, pendingItems, stats] = await Promise.all([
      patientRepository.findById(protocol.patientId).catch(() => undefined),
      escalationRepository.findByPatientId(protocol.patientId).catch(() => []),
      weightLogRepository
        .findByPatientIdAndDateRange(protocol.patientId, startDate)
        .catch(() => []),
      medicationRepository.findByPatientId(protocol.patientId, true).catch(() => []),
      pendingItemRepository.findByPatientId(protocol.patientId).catch(() => []),
      patientProtocolRepository.getProtocolStats(patientProtocolId).catch(() => null),
    ]);

    const protocolEscalations = escalations.filter(
      (e) => e.createdAt && new Date(e.createdAt).getTime() >= startDate.getTime()
    );
    const escalationCounts = protocolEscalations.reduce<Record<string, number>>((acc, e) => {
      acc[e.level] = (acc[e.level] ?? 0) + 1;
      return acc;
    }, {});

    // Weight trajectory: rows come newest-first from the repository.
    const weightValues = weights
      .map((log) => parseFloat(String(log.weightLbs)))
      .filter((value) => Number.isFinite(value));
    const latestWeight = weightValues[0] ?? null;
    const firstWeight = weightValues[weightValues.length - 1] ?? null;
    const weightDelta =
      latestWeight !== null && firstWeight !== null ? round1(latestWeight - firstWeight) : null;
    const weightAlerts = weights.filter((log) => log.alertTriggered).length;

    const adherenceLines = medications.map((med) => {
      const adherence =
        med.adherenceRate != null ? `${round1(parseFloat(String(med.adherenceRate)))}%` : 'n/a';
      const missed = med.missedDosesCount ? `, ${med.missedDosesCount} missed` : '';
      return `${med.medicationName}: ${adherence}${missed}`;
    });

    const openItems = pendingItems.filter(
      (item) => item.status === 'pending' || item.status === 'overdue'
    );

    const patientName =
      [patient?.firstName, patient?.lastName].filter(Boolean).join(' ') || protocol.patientId;

    const bodyLines = [
      `${template.name} (${hfCascade.tier ?? 'unknown'} tier) completed — day ${hfCascade.graduationDay ?? '?'} graduation.`,
      stats
        ? `Calls/SMS: ${stats.completed}/${stats.total} touchpoints completed (${Math.round(stats.completionRate)}%).`
        : null,
      `Escalations during program: ${protocolEscalations.length}` +
        (protocolEscalations.length > 0
          ? ` (${Object.entries(escalationCounts)
              .map(([level, count]) => `${count} ${level}`)
              .join(', ')})`
          : ''),
      latestWeight !== null
        ? `Weight trajectory: ${firstWeight} → ${latestWeight} lbs (${weightDelta! >= 0 ? '+' : ''}${weightDelta} lbs over program, ${weights.length} logs, ${weightAlerts} alerts).`
        : 'Weight trajectory: no weight logs recorded during program.',
      adherenceLines.length > 0
        ? `Adherence: ${adherenceLines.join(' · ')}`
        : 'Adherence: no active medications on record.',
      openItems.length > 0
        ? `Open items (${openItems.length}): ${openItems
            .slice(0, 5)
            .map((item) => item.description)
            .join('; ')}`
        : 'Open items: none.',
    ].filter((line): line is string => Boolean(line));

    await dashboardNotificationRepository.create({
      type: 'graduation_handoff',
      title: `Graduation handoff — ${patientName}`,
      body: bodyLines.join('\n'),
      link: `/clinician-dashboard/patient/${protocol.patientId}`,
      recipientRole: 'clinician',
      actorName: 'HF cascade program',
      payload: {
        patientId: protocol.patientId,
        patientProtocolId,
        tier: hfCascade.tier ?? null,
        escalations: protocolEscalations.slice(0, 10).map((e) => ({
          promptType: e.promptType,
          level: e.level,
          status: e.status,
          createdAt: e.createdAt ? new Date(e.createdAt).toISOString() : null,
        })),
        weight: {
          firstLbs: firstWeight,
          latestLbs: latestWeight,
          deltaLbs: weightDelta,
          logCount: weights.length,
          alertCount: weightAlerts,
        },
        adherence: medications.map((med) => ({
          name: med.medicationName,
          medicationClass: med.medicationClass,
          adherenceRate: med.adherenceRate,
          missedDosesCount: med.missedDosesCount,
        })),
        openItems: openItems.slice(0, 10).map((item) => ({
          id: item.id,
          type: item.itemType,
          description: item.description,
          dueDate: item.dueDate,
          status: item.status,
        })),
      },
    });

    logger.info('Graduation handoff delivered', {
      patientProtocolId,
      patientId: protocol.patientId,
      tier: hfCascade.tier,
      escalations: protocolEscalations.length,
      openItems: openItems.length,
    });
  } catch (error) {
    logger.error('Failed to generate graduation handoff (non-blocking)', error, {
      patientProtocolId,
    });
  }
}
