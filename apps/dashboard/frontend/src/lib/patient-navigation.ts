import { apiFetch } from '../api';
import type { NavigationOutcomeInput, NavigationOutcomeKind, NavigationOutcomeRecord } from '../../../../../packages/common/src/navigation-outcomes';

export function getNavigationOutcomes(patientId: string): Promise<{ outcomes: NavigationOutcomeRecord[] }> {
  return apiFetch(`/api/patients/${encodeURIComponent(patientId)}/navigation-outcomes`);
}

export function saveNavigationOutcome(patientId: string, kind: NavigationOutcomeKind, input: NavigationOutcomeInput): Promise<{ outcome: NavigationOutcomeRecord }> {
  return apiFetch(`/api/patients/${encodeURIComponent(patientId)}/navigation-outcomes/${kind}`, {
    method: 'PUT', body: JSON.stringify(input),
  });
}

export function getNavigationHistory(patientId: string, kind: NavigationOutcomeKind): Promise<{ history: NavigationOutcomeRecord[] }> {
  return apiFetch(`/api/patients/${encodeURIComponent(patientId)}/navigation-outcomes/${kind}/history`);
}
