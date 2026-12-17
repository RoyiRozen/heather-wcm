/**
 * Admin console → "Nurse call line" (FEATURE_NURSE_LIVE_CALLS).
 *
 * The numbers that ring, all at once, when a patient with "Nurse takes the
 * calls" answers a scheduled call. Each nurse hears "MedComm patient call for
 * <first name>. Press 1 to take the call."; the first to press 1 gets the
 * patient. Empty = Heather takes those calls. Hidden with the feature off.
 * API: GET/PUT /api/nurse-line/orgs/:orgId.
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, PhoneForwarded, Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '../../api';
import {
  getNurseLineStatus,
  getOrgNurseLine,
  setOrgNurseLine,
  type NurseLineNumber,
} from '../../api/nurse-line';

interface Org {
  id: string;
  name: string;
}

const inputStyle = { border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' } as const;

export default function NurseLineNumbersCard() {
  const [enabled, setEnabled] = useState(false);
  const [holdSeconds, setHoldSeconds] = useState(30);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [orgId, setOrgId] = useState('');
  const [rows, setRows] = useState<NurseLineNumber[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getNurseLineStatus()
      .then((s) => {
        setEnabled(Boolean(s.enabled));
        if (s.holdSeconds) setHoldSeconds(s.holdSeconds);
      })
      .catch(() => setEnabled(false));
  }, []);

  useEffect(() => {
    if (!enabled) return;
    apiFetch<{ organizations?: Org[] }>('/api/admin/organizations')
      .then((res) => {
        const list = (res.organizations ?? []).map((o) => ({ id: o.id, name: o.name }));
        setOrgs(list);
        if (list.length > 0) setOrgId((current) => current || list[0].id);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load organizations'));
  }, [enabled]);

  const load = useCallback(async (id: string) => {
    if (!id) return;
    try {
      const res = await getOrgNurseLine(id);
      setRows(res.numbers ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the nurse call line');
    }
  }, []);

  useEffect(() => {
    if (enabled) void load(orgId);
  }, [enabled, orgId, load]);

  if (!enabled) return null;

  const save = async () => {
    setBusy(true);
    setSaved(false);
    try {
      const numbers = rows.filter((r) => r.phone.trim());
      const res = await setOrgNurseLine(orgId, numbers);
      setRows(res.numbers ?? numbers);
      setSaved(true);
      setError(null);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save the nurse call line');
    } finally {
      setBusy(false);
    }
  };

  const update = (idx: number, patch: Partial<NurseLineNumber>) =>
    setRows((current) => current.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  return (
    <section className="cc-card mb-6 overflow-hidden" aria-labelledby="nurse-line-title">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            style={{ display: 'inline-flex', flexShrink: 0, alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 10, background: '#E8F1FB', color: '#4E7BA6' }}
          >
            <PhoneForwarded size={16} />
          </span>
          <div className="min-w-0">
            <h2 id="nurse-line-title" className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
              Nurse call line
            </h2>
            <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              For patients with "Nurse takes the calls" on, these phones ring at once when the patient answers. The first nurse to press 1 gets the patient; after {holdSeconds} seconds with no nurse, Heather takes the call.
            </p>
          </div>
        </div>
        <label className="flex items-center gap-2 text-[13px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
          Organization
          <select
            value={orgId}
            onChange={(e) => setOrgId(e.target.value)}
            className="max-w-[220px] rounded-lg bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
            style={inputStyle}
          >
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>
        </label>
      </div>

      <div className="space-y-3 p-5">
        {error && <div className="cc-banner cc-banner--warn" role="alert">{error}</div>}
        {saved && (
          <div className="cc-banner cc-banner--ok" role="status">
            <Check size={16} className="mt-0.5 shrink-0" /> Nurse call line saved
          </div>
        )}
        {rows.length === 0 && (
          <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
            No nurse numbers for this organization. Heather takes every call.
          </p>
        )}
        {rows.map((row, idx) => (
          <div key={idx} className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={row.name}
              onChange={(e) => update(idx, { name: e.target.value })}
              placeholder="Name"
              aria-label="Name"
              className="min-w-[150px] flex-1 rounded-lg bg-white px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
              style={inputStyle}
            />
            <input
              type="tel"
              value={row.phone}
              onChange={(e) => update(idx, { phone: e.target.value })}
              placeholder="Phone"
              aria-label="Phone"
              className="min-w-[150px] flex-1 rounded-lg bg-white px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
              style={inputStyle}
            />
            <button
              type="button"
              onClick={() => setRows((current) => current.filter((_, i) => i !== idx))}
              className="rounded-lg p-2 transition-all hover:bg-[var(--cc-red-bg)]"
              style={{ color: 'var(--cc-red)' }}
              aria-label="Remove from the nurse call line"
            >
              <Trash2 size={16} />
            </button>
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button type="button" className="cc-btn" onClick={() => setRows((current) => [...current, { name: '', phone: '' }])}>
            <Plus size={14} /> Add nurse
          </button>
          <button type="button" className="cc-btn cc-btn--primary" onClick={save} disabled={busy || !orgId}>
            {busy ? 'Saving...' : 'Save nurse call line'}
          </button>
        </div>
      </div>
    </section>
  );
}
