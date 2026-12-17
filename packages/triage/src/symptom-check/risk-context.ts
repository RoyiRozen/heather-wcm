/**
 * STEP 3 of Dr. Jawad's dyspnea workflow: risk context from the chart, never
 * asked. High-risk: age over 65; MI, prior clot or PE, advanced lung disease
 * or advanced HF; recent surgery, hospital stay or bed rest; a night-time
 * conversation (patient-local, nightStartHour to nightEndHour); a caregiver
 * reporting. Unknown counts as high-risk. Pure.
 */
import { anyMatch } from './text';
import type { SymptomCheckConfig } from './types';

export interface RiskInput {
  age?: number | null;
  /** Chart text (diagnoses, history); null = not known. */
  chartText?: string | null;
  /** A recent surgery, hospital stay or bed rest, when known from structured data. */
  recentHospitalStay?: boolean | null;
  /** The patient's local hour (0 to 23); null = not known. */
  localHour?: number | null;
  /** Someone else is reporting on the patient's behalf. */
  caregiverReporting?: boolean;
}

export type RiskFactor = 'age' | 'history' | 'recent' | 'night' | 'caregiver';

export interface RiskContext {
  highRisk: boolean;
  factors: RiskFactor[];
  unknown: RiskFactor[];
}

export function isNightHour(config: SymptomCheckConfig, hour: number): boolean {
  const { nightStartHour: start, nightEndHour: end } = config.settings;
  return start > end ? hour >= start || hour < end : hour >= start && hour < end;
}

export function assessRiskContext(config: SymptomCheckConfig, input: RiskInput): RiskContext {
  const factors: RiskFactor[] = [];
  const unknown: RiskFactor[] = [];
  if (typeof input.age === 'number' && Number.isFinite(input.age)) {
    if (input.age > config.riskContext.ageOver) factors.push('age');
  } else unknown.push('age');

  const chart = typeof input.chartText === 'string' ? input.chartText : null;
  if (chart === null) unknown.push('history');
  else if (anyMatch(config.riskContext.historyPatterns, chart)) factors.push('history');

  if (input.recentHospitalStay === true) factors.push('recent');
  else if (input.recentHospitalStay === false) {
    // known: no
  } else if (chart === null) unknown.push('recent');
  else if (anyMatch(config.riskContext.recentPatterns, chart)) factors.push('recent');

  if (typeof input.localHour === 'number' && input.localHour >= 0 && input.localHour <= 23) {
    if (isNightHour(config, input.localHour)) factors.push('night');
  } else unknown.push('night');

  if (input.caregiverReporting) factors.push('caregiver');
  return { highRisk: factors.length > 0 || unknown.length > 0, factors, unknown };
}
