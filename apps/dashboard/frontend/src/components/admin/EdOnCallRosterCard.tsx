/**
 * Admin console → "ED alerts" card (ED pilot program 2026-10-16, PLAN 6.6.5).
 *
 * The per-organization ED department roster: the ONLY people paged when Heather
 * raises an alert for a patient on an ED protocol. ED alerts never page the
 * organization (heart failure) roster or the global list. An empty list means
 * nobody is paged and every ED alert waits on the dashboard.
 *
 * Minimal on purpose: pick an organization, list name + phone + paging level,
 * save; and the ED active hours (patient local; default 9am to 9pm): outside
 * them ED calls and texts wait for the morning and nobody is paged.
 * API: GET/PUT /api/admin/ed-safety/orgs/:orgId[/roster | /active-hours].
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, Plus, Siren, Trash2 } from 'lucide-react';
import { apiFetch } from '../../api';
import { ED_ROSTER_SAVED_EVENT } from './EdRosterGateBanner';

interface Org {
  id: string;
  name: string;
}

interface RosterRow {
  name: string;
  phone: string;
  minLevel?: 'moderate' | 'urgent' | 'emergency';
}

const LEVEL_OPTIONS: Array<{ value: NonNullable<RosterRow['minLevel']>; label: string }> = [
  { value: 'moderate', label: 'All alerts' },
  { value: 'urgent', label: 'Urgent and emergency' },
  { value: 'emergency', label: 'Emergency only' },
];

const inputStyle = { border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' } as const;

export default function EdOnCallRosterCard() {
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [orgId, setOrgId] = useState('');
  const [rows, setRows] = useState<RosterRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [hours, setHours] = useState<{ start: string; end: string }>({ start: '09:00', end: '21:00' });
  const [hoursSaved, setHoursSaved] = useState(false);

  useEffect(() => {
    apiFetch<{ organizations?: Org[] }>('/api/admin/organizations')
      .then((res) => {
        const list = (res.organizations ?? []).map((o) => ({ id: o.id, name: o.name }));
        setOrgs(list);
        if (list.length > 0) setOrgId((current) => current || list[0].id);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load organizations'));
  }, []);

  const load = useCallback(async (id: string) => {
    if (!id) return;
    try {
      const res = await apiFetch<{ clinicians?: RosterRow[]; activeHours?: { start: string; end: string } }>(
        `/api/admin/ed-safety/orgs/${id}`
      );
      setRows((res.clinicians ?? []).map((c) => ({ name: c.name ?? '', phone: c.phone ?? '', minLevel: c.minLevel })));
      if (res.activeHours) setHours(res.activeHours);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the ED roster');
    }
  }, []);

  useEffect(() => {
    void load(orgId);
  }, [orgId, load]);

  const save = async () => {
    setBusy(true);
    setSaved(false);
    try {
      const clinicians = rows.filter((r) => r.phone.trim());
      const res = await apiFetch<{ clinicians?: RosterRow[] }>(`/api/admin/ed-safety/orgs/${orgId}/roster`, {
        method: 'PUT',
        body: JSON.stringify({ clinicians }),
      });
      setRows(res.clinicians ?? clinicians);
      // R1 N-03: the Admin console's ED roster banner re-checks at once.
      window.dispatchEvent(new Event(ED_ROSTER_SAVED_EVENT));
      setSaved(true);
      setError(null);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save the ED roster');
    } finally {
      setBusy(false);
    }
  };

  const saveHours = async () => {
    setBusy(true);
    setHoursSaved(false);
    try {
      const res = await apiFetch<{ activeHours?: { start: string; end: string } }>(
        `/api/admin/ed-safety/orgs/${orgId}/active-hours`,
        { method: 'PUT', body: JSON.stringify(hours) }
      );
      if (res.activeHours) setHours(res.activeHours);
      setHoursSaved(true);
      setError(null);
      setTimeout(() => setHoursSaved(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save the ED hours');
    } finally {
      setBusy(false);
    }
  };

  const update = (idx: number, patch: Partial<RosterRow>) =>
    setRows((current) => current.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  return (
    <section className="cc-card mb-6 overflow-hidden" aria-labelledby="ed-roster-title">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            style={{ display: 'inline-flex', flexShrink: 0, alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 10, background: '#FBE7E0', color: '#D2553F' }}
          >
            <Siren size={16} />
          </span>
          <div className="min-w-0">
            <h2 id="ed-roster-title" className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
              ED alerts: who gets paged
            </h2>
            <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              Alerts for emergency department patients page only this list. Empty means nobody is paged and the alert waits on the dashboard.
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
        {error && (
          <div className="cc-banner cc-banner--warn" role="alert">{error}</div>
        )}
        {saved && (
          <div className="cc-banner cc-banner--ok" role="status">
            <Check size={16} className="mt-0.5 shrink-0" /> ED roster saved
          </div>
        )}
        {rows.length === 0 && (
          <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
            No one is on the ED roster for this organization.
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
            <select
              value={row.minLevel ?? 'moderate'}
              onChange={(e) => update(idx, { minLevel: e.target.value as RosterRow['minLevel'] })}
              aria-label="Paged for"
              className="rounded-lg bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
              style={inputStyle}
            >
              {LEVEL_OPTIONS.map((l) => (
                <option key={l.value} value={l.value}>{l.label}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setRows((current) => current.filter((_, i) => i !== idx))}
              className="rounded-lg p-2 transition-all hover:bg-[var(--cc-red-bg)]"
              style={{ color: 'var(--cc-red)' }}
              aria-label="Remove from the ED roster"
            >
              <Trash2 size={16} />
            </button>
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button type="button" className="cc-btn" onClick={() => setRows((current) => [...current, { name: '', phone: '' }])}>
            <Plus size={14} /> Add person
          </button>
          <button type="button" className="cc-btn cc-btn--primary" onClick={save} disabled={busy || !orgId}>
            {busy ? 'Saving...' : 'Save ED roster'}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3 pt-3" style={{ borderTop: '1px solid var(--cc-line)' }}>
          <span className="text-[13px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
            Heather's ED hours (patient local time)
          </span>
          <input
            type="time"
            value={hours.start}
            onChange={(e) => setHours((h) => ({ ...h, start: e.target.value }))}
            aria-label="ED hours start"
            className="rounded-lg bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
            style={inputStyle}
          />
          <span className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>to</span>
          <input
            type="time"
            value={hours.end}
            onChange={(e) => setHours((h) => ({ ...h, end: e.target.value }))}
            aria-label="ED hours end"
            className="rounded-lg bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
            style={inputStyle}
          />
          <button type="button" className="cc-btn" onClick={saveHours} disabled={busy || !orgId}>
            Save hours
          </button>
          {hoursSaved && (
            <span className="text-[13px]" role="status" style={{ color: '#4E8C73' }}>
              Hours saved
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
