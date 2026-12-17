/**
 * Admin → EHR connections (close the loop, FEATURE_EHR_FHIR). List, add, pause,
 * and "Test connection" (CapabilityStatement + token: ok, FHIR version,
 * latency). Never shows a secret: a SMART key is referenced by its env var
 * NAME, and the server only says whether that variable is set.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Plus } from 'lucide-react';

import { apiFetch } from '../../api';
import {
  createEhrConnection,
  listEhrConnections,
  testEhrConnection,
  updateEhrConnection,
  type EhrConnectionInput,
  type EhrConnectionTestResult,
  type EhrConnectionView,
  type EhrVendor,
  type EhrWriteMode,
} from '../../api/ehr-connections';
import { Spinner } from '../command-center/primitives';

interface OrgSummary {
  id: string;
  name: string;
  isActive: boolean;
}

const VENDOR_OPTIONS: Array<{ value: EhrVendor; label: string }> = [
  { value: 'hapi_local', label: 'Local HAPI FHIR (demo)' },
  { value: 'epic', label: 'Epic on FHIR' },
  { value: 'oracle', label: 'Oracle Health' },
  { value: 'smart_sandbox', label: 'SMART sandbox' },
  { value: 'fhir_generic', label: 'Other FHIR R4' },
];
const VENDOR_LABELS = Object.fromEntries(VENDOR_OPTIONS.map((o) => [o.value, o.label])) as Record<EhrVendor, string>;
const WRITE_LABELS: Record<EhrWriteMode, string> = { off: 'No write-back', export: 'Export (copy from dashboard)', fhir: 'Write to the EHR' };

const INPUT = 'mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]';
const LABEL = 'text-[13px] font-medium text-[var(--cc-ink-soft)]';

const STATUS_PILL: Record<EhrConnectionView['status'], { text: string; className: string }> = {
  active: { text: 'Active', className: 'bg-[#E5F0EA] text-[#4E8C73]' },
  paused: { text: 'Paused', className: 'bg-[#F8EADB] text-[#B57A43]' },
  error: { text: 'Error', className: 'bg-[#FBE7E0] text-[#D2553F]' },
};

const EMPTY: Omit<EhrConnectionInput, 'organizationId'> = {
  label: '',
  vendor: 'hapi_local',
  fhirBaseUrl: 'http://localhost:8090/fhir',
  authMode: 'none',
  clientId: '',
  privateKeyEnvName: '',
  writeMode: 'off',
  pollEnabled: false,
  pollIntervalMinutes: 15,
};

export default function EhrConnectionsTab() {
  const [organizations, setOrganizations] = useState<OrgSummary[]>([]);
  const [connections, setConnections] = useState<EhrConnectionView[]>([]);
  const [draft, setDraft] = useState({ ...EMPTY, organizationId: '' });
  const [adding, setAdding] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, EhrConnectionTestResult>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [orgResponse, list] = await Promise.all([apiFetch('/api/admin/organizations'), listEhrConnections()]);
      const orgs: OrgSummary[] = (orgResponse.organizations ?? []).filter((o: OrgSummary) => o.isActive !== false);
      setOrganizations(orgs);
      setDraft((d) => ({ ...d, organizationId: d.organizationId || orgs[0]?.id || '' }));
      setConnections(list.connections ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load EHR connections');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const orgName = (id: string) => organizations.find((o) => o.id === id)?.name ?? 'Organization';

  const save = async () => {
    setBusy('new');
    try {
      await createEhrConnection({
        ...draft,
        clientId: draft.authMode === 'smart_backend' ? draft.clientId || null : null,
        privateKeyEnvName: draft.authMode === 'smart_backend' ? draft.privateKeyEnvName || null : null,
      });
      setAdding(false);
      setDraft({ ...EMPTY, organizationId: draft.organizationId });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add the connection');
    } finally {
      setBusy(null);
    }
  };

  const togglePause = async (connection: EhrConnectionView) => {
    setBusy(connection.id);
    try {
      await updateEhrConnection(connection.id, { status: connection.status === 'paused' ? 'active' : 'paused' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update the connection');
    } finally {
      setBusy(null);
    }
  };

  const runTest = async (connection: EhrConnectionView) => {
    setBusy(`test-${connection.id}`);
    try {
      const result = await testEhrConnection(connection.id);
      setTests((t) => ({ ...t, [connection.id]: result }));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Test failed');
    } finally {
      setBusy(null);
    }
  };

  if (loading) return <div className="cc-card p-8" aria-label="Loading EHR connections"><Spinner /></div>;

  return (
    <div className="space-y-6">
      {error && (
        <div className="cc-banner cc-banner--error" role="alert">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      <div className="cc-card p-5 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0" style={{ flexBasis: '100%' }}>
            <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>EHR connections</h3>
            <p className="mt-1 max-w-[95ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
              FHIR R4 servers Heather reads discharges from. Keys are referenced by environment variable name only
              (EHR_…_PRIVATE_KEY_B64); write-back is allowed only for hosts on the write allow-list.
            </p>
          </div>
          <button type="button" className="cc-btn cc-btn--primary cc-btn--sm" disabled={adding || !organizations.length} onClick={() => setAdding(true)}>
            <Plus size={15} /> Add connection
          </button>
        </div>
      </div>

      {adding && (
        <div className="cc-card p-5" style={{ outline: '2px solid var(--cc-sky-deep)', outlineOffset: -1 }}>
          <p className="text-base font-semibold text-[var(--cc-slate)]">New EHR connection</p>
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
            <label className={LABEL}>
              Organization
              <select className={INPUT} value={draft.organizationId} onChange={(e) => setDraft((d) => ({ ...d, organizationId: e.target.value }))}>
                {organizations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
            </label>
            <label className={LABEL}>
              Label
              <input className={INPUT} maxLength={120} value={draft.label} onChange={(e) => setDraft((d) => ({ ...d, label: e.target.value }))} />
            </label>
            <label className={LABEL}>
              Vendor
              <select className={INPUT} value={draft.vendor} onChange={(e) => setDraft((d) => ({ ...d, vendor: e.target.value as EhrVendor }))}>
                {VENDOR_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            <label className={LABEL}>
              FHIR base URL
              <input className={INPUT} value={draft.fhirBaseUrl} onChange={(e) => setDraft((d) => ({ ...d, fhirBaseUrl: e.target.value }))} />
            </label>
            <label className={LABEL}>
              Authentication
              <select className={INPUT} value={draft.authMode} onChange={(e) => setDraft((d) => ({ ...d, authMode: e.target.value as 'none' | 'smart_backend' }))}>
                <option value="none">None (open server)</option>
                <option value="smart_backend">SMART backend services</option>
              </select>
            </label>
            <label className={LABEL}>
              Write-back
              <select className={INPUT} value={draft.writeMode} onChange={(e) => setDraft((d) => ({ ...d, writeMode: e.target.value as EhrWriteMode }))}>
                {(Object.keys(WRITE_LABELS) as EhrWriteMode[]).map((m) => <option key={m} value={m}>{WRITE_LABELS[m]}</option>)}
              </select>
            </label>
            {draft.authMode === 'smart_backend' && (
              <>
                <label className={LABEL}>
                  Client ID
                  <input className={INPUT} value={draft.clientId ?? ''} onChange={(e) => setDraft((d) => ({ ...d, clientId: e.target.value }))} />
                </label>
                <label className={LABEL}>
                  Private key env var name
                  <input
                    className={INPUT}
                    placeholder="EHR_EPIC_SANDBOX_PRIVATE_KEY_B64"
                    value={draft.privateKeyEnvName ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, privateKeyEnvName: e.target.value.toUpperCase() }))}
                  />
                </label>
              </>
            )}
            <label className="inline-flex items-center gap-2 text-sm font-medium text-[var(--cc-ink)]">
              <input type="checkbox" checked={draft.pollEnabled} onChange={(e) => setDraft((d) => ({ ...d, pollEnabled: e.target.checked }))} />
              Poll for new discharges
            </label>
            <label className={LABEL}>
              Poll every (minutes)
              <input type="number" min={1} max={1440} className={INPUT} value={draft.pollIntervalMinutes} onChange={(e) => setDraft((d) => ({ ...d, pollIntervalMinutes: Number(e.target.value) }))} />
            </label>
            <div className="flex justify-end gap-2 md:col-span-2">
              <button type="button" className="cc-btn" onClick={() => setAdding(false)}>Cancel</button>
              <button type="button" className="cc-btn cc-btn--primary" disabled={busy === 'new' || !draft.label || !draft.organizationId} onClick={() => void save()}>
                {busy === 'new' ? 'Saving…' : 'Save connection'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="space-y-3">
        {connections.map((c) => {
          const pill = STATUS_PILL[c.status];
          const test = tests[c.id];
          return (
            <div key={c.id} className="cc-card p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1" style={{ flexBasis: 360 }}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex rounded-full bg-[#E8F1FA] px-2.5 py-1 text-xs font-semibold text-[#4E7BA6]">{VENDOR_LABELS[c.vendor]}</span>
                    <p className="min-w-0 truncate text-base font-semibold text-[var(--cc-slate)]">{c.label}</p>
                    <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${pill.className}`}>{pill.text}</span>
                  </div>
                  <p className="mt-2 break-all text-[13px] text-[var(--cc-ink-soft)]">
                    {orgName(c.organizationId)} · {c.fhirBaseUrl}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <span className="rounded-full bg-[#f3f4f6] px-2.5 py-1 text-xs font-medium text-[var(--cc-ink-soft)]">
                      {c.authMode === 'smart_backend' ? `SMART · ${c.privateKeyEnvName ?? 'no key name'} ${c.privateKeySet ? '(set)' : '(not set)'}` : 'No auth'}
                    </span>
                    <span className="rounded-full bg-[#f3f4f6] px-2.5 py-1 text-xs font-medium text-[var(--cc-ink-soft)]">{WRITE_LABELS[c.writeMode]}</span>
                    <span className="rounded-full bg-[#f3f4f6] px-2.5 py-1 text-xs font-medium text-[var(--cc-ink-soft)]">
                      {c.pollEnabled ? `Polls every ${c.pollIntervalMinutes} min` : 'Polling off'}
                    </span>
                  </div>
                  {c.lastError && <p className="mt-3 text-[13px] text-[#D2553F]">Last error: {c.lastError}</p>}
                  {test && (
                    <p className={`mt-3 text-[13px] ${test.ok ? 'text-[#4E8C73]' : 'text-[#D2553F]'}`}>
                      {test.ok
                        ? `Connected · FHIR ${test.fhirVersion ?? 'unknown'}${test.tokenOk ? ' · token ok' : ''} · ${test.latencyMs} ms`
                        : `Failed · ${test.error ?? 'unknown error'} · ${test.latencyMs} ms`}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button type="button" className="cc-btn cc-btn--sm cc-btn--sky" disabled={busy === `test-${c.id}`} onClick={() => void runTest(c)}>
                    {busy === `test-${c.id}` ? 'Testing…' : 'Test connection'}
                  </button>
                  <button type="button" className="cc-btn cc-btn--sm" disabled={busy === c.id} onClick={() => void togglePause(c)}>
                    {c.status === 'paused' ? 'Resume' : 'Pause'}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
        {connections.length === 0 && !error && (
          <div className="cc-card p-8 text-center text-sm text-[var(--cc-ink-soft)]">No EHR connections yet.</div>
        )}
      </div>
    </div>
  );
}
