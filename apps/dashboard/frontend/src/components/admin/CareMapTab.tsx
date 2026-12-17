/**
 * Admin → Escalation care map (Laura's units, Wave 3).
 *
 * Per-organization menu of the destinations an escalation can be routed to
 * WITHIN its severity band: same-day PCP, house visit, clinic, SNF evaluation,
 * ED, 911. Each row: enable toggle, the site's own label, contact, hours,
 * criteria notes. 911 is always on and cannot be disabled (the API rejects it).
 *
 * Configuration only — nothing consumes this until FEATURE_DISPOSITION_ROUTING
 * is on, when Heather starts recommending a destination from the ACTIVE rows.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Lock } from 'lucide-react';
import { apiFetch } from '../../api';
import { Spinner } from '../command-center/primitives';

type CareSettingType = 'pcp_same_day' | 'house_visit' | 'clinic' | 'snf_eval' | 'ed' | 'er_911';
type ContactChannel = 'phone' | 'sms' | 'dashboard' | 'page';

interface OrgSummary {
  id: string;
  name: string;
  slug: string | null;
  isActive: boolean;
}

interface CareSetting {
  id: string;
  organizationId: string;
  settingType: CareSettingType;
  label: string | null;
  contactName: string | null;
  contactChannel: ContactChannel | null;
  contactValue: string | null;
  availabilityHours: Record<string, unknown>;
  criteriaNotes: string | null;
  isActive: boolean;
  sortOrder: number;
}

interface MenuEntry {
  settingType: CareSettingType;
  defaultLabel: string;
  locked: boolean;
  setting: CareSetting | null;
}

interface Draft {
  label: string;
  contactName: string;
  contactChannel: ContactChannel | '';
  contactValue: string;
  hoursText: string; // e.g. "Mon–Fri 8–17 ET" (stored as availabilityHours.note)
  criteriaNotes: string;
}

const CHANNELS: Array<{ value: ContactChannel; label: string }> = [
  { value: 'phone', label: 'Phone' },
  { value: 'sms', label: 'SMS' },
  { value: 'page', label: 'Page' },
  { value: 'dashboard', label: 'Dashboard only' },
];

const DEFAULT_CRITERIA: Record<CareSettingType, string> = {
  pcp_same_day: 'Yellow-zone change a same-day primary-care visit can assess and treat.',
  house_visit: 'Yellow-zone change in a homebound or transport-limited participant.',
  clinic: 'Yellow-zone change; participant can travel; capacity same/next day.',
  snf_eval: 'Functional decline or caregiver strain suggesting a higher level of care.',
  ed: 'Needs same-day imaging/labs/IV therapy beyond outpatient capacity; not a 911 emergency.',
  er_911: 'RED-zone: severe breathing trouble, chest pain, syncope, new confusion, cyanosis.',
};

function draftFrom(entry: MenuEntry): Draft {
  const s = entry.setting;
  const note = (s?.availabilityHours as { note?: unknown } | undefined)?.note;
  return {
    label: s?.label ?? '',
    contactName: s?.contactName ?? '',
    contactChannel: s?.contactChannel ?? '',
    contactValue: s?.contactValue ?? '',
    hoursText: typeof note === 'string' ? note : '',
    criteriaNotes: s?.criteriaNotes ?? DEFAULT_CRITERIA[entry.settingType],
  };
}

export default function CareMapTab() {
  const [organizations, setOrganizations] = useState<OrgSummary[]>([]);
  const [orgId, setOrgId] = useState<string>('');
  const [menu, setMenu] = useState<MenuEntry[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [editing, setEditing] = useState<CareSettingType | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<CareSettingType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadOrganizations = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/organizations');
      const orgs: OrgSummary[] = (res.organizations ?? []).filter((o: OrgSummary) => o.isActive !== false);
      setOrganizations(orgs);
      setOrgId((current) => current || orgs[0]?.id || '');
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load organizations');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadMenu = useCallback(async (organizationId: string) => {
    if (!organizationId) return;
    try {
      const res = await apiFetch(`/api/care-settings/${organizationId}`);
      const entries: MenuEntry[] = res.menu ?? [];
      setMenu(entries);
      setDrafts(Object.fromEntries(entries.map((e) => [e.settingType, draftFrom(e)])));
      setEditing(null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load care map');
    }
  }, []);

  useEffect(() => {
    void loadOrganizations();
  }, [loadOrganizations]);

  useEffect(() => {
    void loadMenu(orgId);
  }, [orgId, loadMenu]);

  const activeCount = useMemo(() => menu.filter((m) => m.setting?.isActive).length, [menu]);

  const toggleActive = async (entry: MenuEntry) => {
    if (entry.locked) return;
    const next = !(entry.setting?.isActive ?? false);
    setBusy(entry.settingType);
    setNotice(null);
    try {
      await apiFetch(`/api/care-settings/${orgId}/${entry.settingType}/active`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: next }),
      });
      await loadMenu(orgId);
      setNotice(`${entry.defaultLabel} ${next ? 'enabled' : 'disabled'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update');
    } finally {
      setBusy(null);
    }
  };

  const save = async (entry: MenuEntry) => {
    const draft = drafts[entry.settingType];
    if (!draft) return;
    setBusy(entry.settingType);
    setNotice(null);
    try {
      await apiFetch(`/api/care-settings/${orgId}/${entry.settingType}`, {
        method: 'PUT',
        body: JSON.stringify({
          label: draft.label || null,
          contactName: draft.contactName || null,
          contactChannel: draft.contactChannel || null,
          contactValue: draft.contactValue || null,
          availabilityHours: draft.hoursText ? { note: draft.hoursText } : {},
          criteriaNotes: draft.criteriaNotes || null,
          // Saving details on a row that doesn't exist yet creates it; keep the
          // existing active state (or the default) rather than flipping it.
          ...(entry.setting ? {} : { isActive: entry.locked }),
        }),
      });
      await loadMenu(orgId);
      setNotice(`${entry.defaultLabel} saved.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setBusy(null);
    }
  };

  const updateDraft = (type: CareSettingType, patch: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [type]: { ...prev[type], ...patch } }));

  if (loading) {
    return (
      <div className="cc-card p-8" aria-label="Loading care map">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="cc-banner cc-banner--error" role="alert">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      {notice && (
        <div className="cc-banner cc-banner--ok" role="status">{notice}</div>
      )}

      <div className="cc-card p-5 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0" style={{ flexBasis: '100%' }}>
            <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>Escalation care map</h3>
            <p className="mt-1 max-w-[95ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
              Where a same-day (yellow-zone) escalation can be routed at this site. Severity is never
              changed by this. RED zone always means 911. Heather only recommends from the enabled
              destinations, and only once disposition routing is switched on.
            </p>
          </div>
          <label className="text-sm font-medium text-[var(--cc-ink-soft)]">
            Organization{' '}
            <select
              value={orgId}
              onChange={(e) => setOrgId(e.target.value)}
              className="ml-1 rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
            >
              {organizations.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
          <p className="cc-eyebrow pb-3">
            <span className="cc-mono">{activeCount}</span> of <span className="cc-mono">{menu.length}</span> destinations enabled
          </p>
        </div>
      </div>

      <div className="space-y-3">
        {menu.map((entry) => {
          const draft = drafts[entry.settingType];
          const isActive = entry.setting?.isActive ?? entry.locked;
          const isEditing = editing === entry.settingType;
          const isBusy = busy === entry.settingType;
          return (
            <div
              key={entry.settingType}
              className="cc-card p-5"
              style={isEditing ? { outline: '2px solid var(--cc-sky-deep)', outlineOffset: -1 } : undefined}
            >
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
                <div className="min-w-0 flex-1" style={{ flexBasis: 320 }}>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="min-w-0 truncate text-base font-semibold text-[var(--cc-slate)]">
                      {entry.setting?.label || entry.defaultLabel}
                    </p>
                    <span
                      className={`inline-flex shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${
                        isActive ? 'bg-[#E5F0EA] text-[#345c4c]' : 'bg-[#f3f4f6] text-[var(--cc-ink-soft)]'
                      }`}
                    >
                      {isActive ? 'Enabled' : 'Off'}
                    </span>
                    {entry.locked && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#FBE7E0] px-2.5 py-1 text-xs font-semibold text-[#8c3829]">
                        <Lock size={12} />
                        Always on
                      </span>
                    )}
                  </div>
                  <p className="mt-1 break-words text-[13px] text-[var(--cc-ink-soft)]">
                    {entry.defaultLabel}
                    {entry.setting?.contactName || entry.setting?.contactValue
                      ? ` · ${[entry.setting?.contactName, entry.setting?.contactValue].filter(Boolean).join(' ')}`
                      : ''}
                    {typeof (entry.setting?.availabilityHours as { note?: unknown } | undefined)?.note === 'string'
                      ? ` · ${(entry.setting?.availabilityHours as { note: string }).note}`
                      : ''}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditing(isEditing ? null : entry.settingType)}
                    className="cc-btn cc-btn--sm"
                    aria-expanded={isEditing}
                  >
                    {isEditing ? 'Close' : 'Edit'}
                  </button>
                  <button
                    type="button"
                    disabled={entry.locked || isBusy}
                    onClick={() => void toggleActive(entry)}
                    className={entry.locked ? 'cc-btn cc-btn--sm' : isActive ? 'cc-btn cc-btn--sm' : 'cc-btn cc-btn--sm cc-btn--sky'}
                    style={
                      entry.locked
                        ? { minWidth: 92, opacity: 1, background: '#f3f4f6', borderColor: 'var(--cc-line)', color: 'var(--cc-ink-soft)' }
                        : { minWidth: 92 }
                    }
                    title={entry.locked ? '911 is always available and cannot be disabled' : undefined}
                    aria-label={entry.locked ? 'Locked: 911 is always available and cannot be disabled' : undefined}
                  >
                    {entry.locked && <Lock size={13} />}
                    {entry.locked ? 'Locked' : isActive ? 'Disable' : 'Enable'}
                  </button>
                </div>
              </div>

              {isEditing && draft && (
                <div className="mt-5 grid grid-cols-1 gap-4 border-t border-[var(--cc-line)] pt-5 md:grid-cols-2">
                  <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
                    Site label
                    <input
                      value={draft.label}
                      onChange={(e) => updateDraft(entry.settingType, { label: e.target.value })}
                      placeholder={entry.defaultLabel}
                      className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                    />
                  </label>
                  <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
                    Contact name
                    <input
                      value={draft.contactName}
                      onChange={(e) => updateDraft(entry.settingType, { contactName: e.target.value })}
                      className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                    />
                  </label>
                  <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
                    Contact channel
                    <select
                      value={draft.contactChannel}
                      onChange={(e) =>
                        updateDraft(entry.settingType, { contactChannel: e.target.value as ContactChannel | '' })
                      }
                      className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                    >
                      <option value="">None</option>
                      {CHANNELS.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
                    Contact value (number / target)
                    <input
                      value={draft.contactValue}
                      onChange={(e) => updateDraft(entry.settingType, { contactValue: e.target.value })}
                      className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                    />
                  </label>
                  <label className="text-[13px] font-medium text-[var(--cc-ink-soft)] md:col-span-2">
                    Availability (free text, e.g. "Mon–Fri 8am–5pm ET")
                    <input
                      value={draft.hoursText}
                      onChange={(e) => updateDraft(entry.settingType, { hoursText: e.target.value })}
                      className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                    />
                  </label>
                  <label className="text-[13px] font-medium text-[var(--cc-ink-soft)] md:col-span-2">
                    Criteria: when Heather should recommend this destination
                    <textarea
                      value={draft.criteriaNotes}
                      onChange={(e) => updateDraft(entry.settingType, { criteriaNotes: e.target.value })}
                      rows={2}
                      className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                    />
                  </label>
                  <div className="md:col-span-2 flex justify-end">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void save(entry)}
                      className="cc-btn cc-btn--primary"
                    >
                      {isBusy ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
