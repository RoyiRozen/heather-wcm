/**
 * EHR connections client (close the loop, FEATURE_EHR_FHIR). Mirrors
 * apps/api/src/routes/ehr-connections.ts. The server never returns a key value —
 * only the env var NAME and whether it is set.
 */
import { apiFetch } from '../api';

export type EhrVendor = 'hapi_local' | 'epic' | 'oracle' | 'smart_sandbox' | 'fhir_generic';
export type EhrWriteMode = 'off' | 'export' | 'fhir';

export interface EhrConnectionView {
  id: string;
  organizationId: string;
  label: string;
  vendor: EhrVendor;
  fhirBaseUrl: string;
  authMode: 'none' | 'smart_backend';
  clientId: string | null;
  privateKeyEnvName: string | null;
  privateKeySet: boolean | null;
  tokenUrl: string | null;
  scopes: string | null;
  writeMode: EhrWriteMode;
  writeAllowedHost: boolean;
  pollEnabled: boolean;
  pollIntervalMinutes: number;
  lastPolledAt: string | null;
  status: 'active' | 'paused' | 'error';
  lastError: string | null;
}

export interface EhrConnectionInput {
  organizationId: string;
  label: string;
  vendor: EhrVendor;
  fhirBaseUrl: string;
  authMode: 'none' | 'smart_backend';
  clientId?: string | null;
  privateKeyEnvName?: string | null;
  writeMode?: EhrWriteMode;
  pollEnabled?: boolean;
  pollIntervalMinutes?: number;
}

export interface EhrConnectionTestResult {
  ok: boolean;
  fhirVersion: string | null;
  tokenOk: boolean | null;
  latencyMs: number;
  error: string | null;
}

export function getEhrConnectionsStatus(): Promise<{ enabled: boolean }> {
  return apiFetch('/api/ehr-connections/status');
}

export function listEhrConnections(): Promise<{ connections: EhrConnectionView[] }> {
  return apiFetch('/api/ehr-connections');
}

export function createEhrConnection(input: EhrConnectionInput): Promise<{ connection: EhrConnectionView }> {
  return apiFetch('/api/ehr-connections', { method: 'POST', body: JSON.stringify(input), headers: { 'Content-Type': 'application/json' } });
}

export function updateEhrConnection(id: string, patch: Partial<EhrConnectionInput> & { status?: 'active' | 'paused' }): Promise<{ connection: EhrConnectionView }> {
  return apiFetch(`/api/ehr-connections/${id}`, { method: 'PATCH', body: JSON.stringify(patch), headers: { 'Content-Type': 'application/json' } });
}

export function testEhrConnection(id: string): Promise<EhrConnectionTestResult> {
  return apiFetch(`/api/ehr-connections/${id}/test`, { method: 'POST' });
}
