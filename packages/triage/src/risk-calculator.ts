/**
 * Risk Calculator
 * Calculates RED/YELLOW/GREEN risk scores for patients based on multiple factors
 * Per MedComm specification
 */

import type { Patient, Escalation, WeightLog, Medication } from '../../storage/src/schema';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('risk-calculator');

export type RiskLevel = 'red' | 'yellow' | 'green';

export interface RiskScore {
  level: RiskLevel;
  score: number;
  factors: RiskFactor[];
  recommendations: string[];
}

export interface RiskFactor {
  category: string;
  points: number;
  description: string;
}

/**
 * Calculate comprehensive risk score for a patient
 * 
 * Scoring Algorithm:
 * - Weight gain ≥3 lbs in 24h: +50 points (RED threshold)
 * - SOB severity 6+/10: +40 points
 * - Missed meds ≥2 doses: +30 points
 * - Prior readmissions: +20 points
 * - Emergency escalation: +60 points
 * - Urgent escalation: +40 points
 * - Moderate escalation: +20 points
 * 
 * Risk Levels:
 * - RED: score >= 70 (immediate action required)
 * - YELLOW: score >= 30 (follow-up within 24-48h)
 * - GREEN: score < 30 (monitoring)
 */
export function calculateRiskScore(
  patient: Patient,
  escalations: Escalation[],
  weightLogs: WeightLog[],
  medications: Medication[]
): RiskScore {
  let score = 0;
  const factors: RiskFactor[] = [];
  const recommendations: string[] = [];

  // 1. WEIGHT ANALYSIS
  if (weightLogs.length >= 2) {
    const latestWeight = parseFloat(weightLogs[0].weightLbs as string);
    const previousWeight = parseFloat(weightLogs[1].weightLbs as string);
    const weightChange = latestWeight - previousWeight;

    // Recent weight log analysis
    const latestLogDate = new Date(weightLogs[0].loggedAt);
    const now = new Date();
    const hoursSinceLog = (now.getTime() - latestLogDate.getTime()) / (1000 * 60 * 60);

    if (weightChange >= 3 && hoursSinceLog <= 24) {
      score += 50;
      factors.push({
        category: 'Weight',
        points: 50,
        description: `Rapid weight gain: +${weightChange.toFixed(1)} lbs in 24h`,
      });
      recommendations.push('Immediate nurse call required - assess for fluid overload');
    } else if (weightChange >= 2 && hoursSinceLog <= 48) {
      score += 30;
      factors.push({
        category: 'Weight',
        points: 30,
        description: `Concerning weight gain: +${weightChange.toFixed(1)} lbs in 48h`,
      });
      recommendations.push('Schedule nurse follow-up within 24h');
    }

    // Check against baseline
    if (patient.baselineWeightLbs) {
      const baselineWeight = parseFloat(patient.baselineWeightLbs as string);
      const changeFromBaseline = latestWeight - baselineWeight;

      if (changeFromBaseline >= 5) {
        score += 40;
        factors.push({
          category: 'Weight',
          points: 40,
          description: `+${changeFromBaseline.toFixed(1)} lbs from baseline`,
        });
        recommendations.push('Review diuretic dose');
      }
    }

    // WEEKLY WEIGHT TREND ANALYSIS (7-day rolling window)
    // Filter logs to last 7 days
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    
    const logsInWeek = weightLogs.filter(log => new Date(log.loggedAt) >= sevenDaysAgo);
    
    if (logsInWeek.length >= 2) {
      // logs are sorted DESC, so first = newest, last = oldest
      const newestInWeek = parseFloat(logsInWeek[0].weightLbs as string);
      const oldestInWeek = parseFloat(logsInWeek[logsInWeek.length - 1].weightLbs as string);
      const weeklyGain = newestInWeek - oldestInWeek;

      // Calculate actual days covered
      const daysCovered = Math.ceil(
        (new Date(logsInWeek[0].loggedAt).getTime() - new Date(logsInWeek[logsInWeek.length - 1].loggedAt).getTime()) /
          (1000 * 60 * 60 * 24)
      );

      if (weeklyGain >= 5 && daysCovered >= 3) {
        // 5+ lbs gain over week (or shorter period) - concerning trend
        score += 45;
        factors.push({
          category: 'Weight Trend',
          points: 45,
          description: `Weekly weight gain: +${weeklyGain.toFixed(1)} lbs over ${daysCovered} days`,
        });
        recommendations.push('Review fluid status - sustained weight gain indicates possible fluid retention');
      } else if (weeklyGain >= 3 && daysCovered >= 3) {
        // 3-5 lbs gain - moderate concern
        score += 25;
        factors.push({
          category: 'Weight Trend',
          points: 25,
          description: `Gradual weight gain: +${weeklyGain.toFixed(1)} lbs over ${daysCovered} days`,
        });
        recommendations.push('Monitor weight trend closely - consider dietary sodium review');
      }
    }
  }

  // 2. ESCALATION ANALYSIS
  const unreviewedEscalations = escalations.filter((e) => e.status === 'unreviewed');
  const last24hEscalations = escalations.filter((e) => {
    const escalationDate = new Date(e.createdAt);
    const now = new Date();
    const hoursSince = (now.getTime() - escalationDate.getTime()) / (1000 * 60 * 60);
    return hoursSince <= 24;
  });

  // Emergency escalations in last 24h
  const emergencyCount = last24hEscalations.filter((e) => e.level === 'emergency').length;
  if (emergencyCount > 0) {
    score += 60;
    factors.push({
      category: 'Escalations',
      points: 60,
      description: `${emergencyCount} emergency escalation(s) in last 24h`,
    });
    recommendations.push('EMERGENCY - Immediate medical attention required');
  }

  // Urgent escalations
  const urgentCount = last24hEscalations.filter((e) => e.level === 'urgent').length;
  if (urgentCount > 0) {
    score += 40;
    factors.push({
      category: 'Escalations',
      points: 40,
      description: `${urgentCount} urgent escalation(s) in last 24h`,
    });
    recommendations.push('Urgent nurse assessment needed');
  }

  // Moderate escalations
  const moderateCount = last24hEscalations.filter((e) => e.level === 'moderate').length;
  if (moderateCount > 0) {
    score += 20;
    factors.push({
      category: 'Escalations',
      points: 20,
      description: `${moderateCount} moderate escalation(s) in last 24h`,
    });
    recommendations.push('Schedule follow-up call within 48h');
  }

  // Multiple unreviewed escalations
  if (unreviewedEscalations.length >= 3) {
    score += 25;
    factors.push({
      category: 'Escalations',
      points: 25,
      description: `${unreviewedEscalations.length} unreviewed escalations`,
    });
    recommendations.push('Multiple pending escalations require review');
  }

  // 3. MEDICATION ADHERENCE
  const activeMeds = medications.filter((m) => m.isActive);
  const problematicMeds = activeMeds.filter((m) => (m.missedDosesCount || 0) >= 2);

  if (problematicMeds.length > 0) {
    const totalMissedDoses = problematicMeds.reduce(
      (sum, m) => sum + (m.missedDosesCount || 0),
      0
    );

    if (totalMissedDoses >= 4) {
      score += 40;
      factors.push({
        category: 'Medication',
        points: 40,
        description: `Multiple missed doses (${totalMissedDoses} total)`,
      });
      recommendations.push('Adherence counseling required - assess barriers');
    } else if (totalMissedDoses >= 2) {
      score += 25;
      factors.push({
        category: 'Medication',
        points: 25,
        description: `Missed medication doses (${totalMissedDoses} total)`,
      });
      recommendations.push('Follow up on medication adherence');
    }

    problematicMeds.forEach((med) => {
      if (med.medicationName.toLowerCase().includes('lasix') || 
          med.medicationName.toLowerCase().includes('furosemide')) {
        score += 15; // Diuretic non-adherence is critical
        factors.push({
          category: 'Medication',
          points: 15,
          description: 'Missed diuretic doses (critical medication)',
        });
      }
    });
  }

  // 4. DAYS POST-DISCHARGE RISK
  if (patient.dischargeDate) {
    const dischargeDate = new Date(patient.dischargeDate);
    const now = new Date();
    const daysPostDischarge = Math.floor((now.getTime() - dischargeDate.getTime()) / (1000 * 60 * 60 * 24));

    // Days 1-3 are highest risk
    if (daysPostDischarge >= 0 && daysPostDischarge <= 3) {
      score += 15;
      factors.push({
        category: 'Post-Discharge',
        points: 15,
        description: `Day ${daysPostDischarge} post-discharge (high-risk period)`,
      });
      recommendations.push('Intensified monitoring during high-risk post-discharge period');
    } else if (daysPostDischarge > 3 && daysPostDischarge <= 7) {
      score += 10;
      factors.push({
        category: 'Post-Discharge',
        points: 10,
        description: `Day ${daysPostDischarge} post-discharge`,
      });
    }
  }

  // 5. DETERMINE RISK LEVEL
  let level: RiskLevel;
  if (score >= 70) {
    level = 'red';
    if (!recommendations.includes('EMERGENCY - Immediate medical attention required')) {
      recommendations.unshift('RED FLAG - Immediate action required within 2 hours');
    }
  } else if (score >= 30) {
    level = 'yellow';
    if (recommendations.length === 0) {
      recommendations.push('Schedule nurse follow-up within 24-48 hours');
    }
  } else {
    level = 'green';
    if (recommendations.length === 0) {
      recommendations.push('Continue routine monitoring');
    }
  }

  logger.info('Risk score calculated', {
    patientId: patient.id,
    level,
    score,
    factorCount: factors.length,
  });

  return {
    level,
    score,
    factors,
    recommendations,
  };
}

/**
 * Calculate risk scores for multiple patients
 */
export async function calculateRiskScoresForPatients(
  patientsData: Array<{
    patient: Patient;
    escalations: Escalation[];
    weightLogs: WeightLog[];
    medications: Medication[];
  }>
): Promise<Map<string, RiskScore>> {
  const riskScores = new Map<string, RiskScore>();

  for (const data of patientsData) {
    const riskScore = calculateRiskScore(
      data.patient,
      data.escalations,
      data.weightLogs,
      data.medications
    );
    riskScores.set(data.patient.id, riskScore);
  }

  return riskScores;
}

/**
 * Get risk level color for UI display
 */
export function getRiskLevelColor(level: RiskLevel): string {
  switch (level) {
    case 'red':
      return '#dc2626'; // red-600
    case 'yellow':
      return '#d97706'; // yellow-600
    case 'green':
      return '#16a34a'; // green-600
  }
}

/**
 * Get risk level label for UI display
 */
export function getRiskLevelLabel(level: RiskLevel): string {
  switch (level) {
    case 'red':
      return 'RED FLAG - Action Now';
    case 'yellow':
      return 'YELLOW - Schedule Call';
    case 'green':
      return 'GREEN - Monitoring';
  }
}

