/** Admin editor for organization-owned follow-up routing destinations. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Plus } from 'lucide-react';
import {
  apiFetch,
  createFollowupDestination,
  deactivateFollowupDestination,
  listFollowupDestinations,
  updateFollowupDestination,
  type FollowupDestination,
  type FollowupDestinationInput,
  type FollowupDestinationKind,
  type FollowupDestinationPayerClass,
  type FollowupDestinationSchedulingMode,
} from '../../api';
import { Spinner } from '../command-center/primitives';

interface OrgSummary {
  id: string;
  name: string;
  slug: string | null;
  isActive: boolean;
}

interface Draft {
  kind: FollowupDestinationKind;
  label: string;
  schedulingMode: FollowupDestinationSchedulingMode;
  specialtiesText: string;
  payerClasses: FollowupDestinationPayerClass[];
  phone: string;
  address: string;
  hoursText: string;
  notes: string;
  priorityOrder: number;
  isActive: boolean;
}

const KIND_OPTIONS: Array<{ value: FollowupDestinationKind; label: string }> = [
  { value: 'specialist_clinic', label: 'Specialist clinic' },
  { value: 'pcp_clinic', label: 'Primary care clinic' },
  { value: 'fqhc', label: 'Federally qualified health center' },
  { value: 'community_health_center', label: 'Community health center' },
  { value: 'financial_counseling', label: 'Financial counseling' },
  { value: 'coverage_enrollment_assister', label: 'Coverage enrollment assister' },
  { value: 'charity_pharmacy', label: 'Charity pharmacy' },
  { value: 'community_resource', label: 'Community resource' },
];

const SCHEDULING_OPTIONS: Array<{ value: FollowupDestinationSchedulingMode; label: string }> = [
  { value: 'coordinator_call', label: 'Coordinator calls' },
  { value: 'patient_calls', label: 'Patient calls' },
  { value: 'referral_only', label: 'Referral only' },
  { value: 'info_only', label: 'Information only' },
];

const PAYER_OPTIONS: Array<{ value: FollowupDestinationPayerClass; label: string }> = [
  { value: 'commercial', label: 'Commercial' },
  { value: 'medicare', label: 'Medicare' },
  { value: 'medicaid', label: 'Medicaid' },
  { value: 'uninsured', label: 'Uninsured' },
  { value: 'unknown', label: 'Unknown' },
];

const KIND_LABELS = Object.fromEntries(KIND_OPTIONS.map((option) => [option.value, option.label])) as Record<
  FollowupDestinationKind,
  string
>;
const SCHEDULING_LABELS = Object.fromEntries(
  SCHEDULING_OPTIONS.map((option) => [option.value, option.label])
) as Record<FollowupDestinationSchedulingMode, string>;
const PAYER_VALUES = new Set(PAYER_OPTIONS.map((option) => option.value));

const EMPTY_DRAFT: Draft = {
  kind: 'specialist_clinic',
  label: '',
  schedulingMode: 'coordinator_call',
  specialtiesText: '',
  payerClasses: [],
  phone: '',
  address: '',
  hoursText: '',
  notes: '',
  priorityOrder: 0,
  isActive: true,
};

function draftFrom(destination: FollowupDestination): Draft {
  const note = (destination.availabilityHours as { note?: unknown } | undefined)?.note;
  return {
    kind: destination.kind,
    label: destination.label,
    schedulingMode: destination.schedulingMode,
    specialtiesText: destination.specialties.join(', '),
    payerClasses: destination.payerClasses.filter(
      (value): value is FollowupDestinationPayerClass => PAYER_VALUES.has(value as FollowupDestinationPayerClass)
    ),
    phone: destination.phone ?? '',
    address: destination.address ?? '',
    hoursText: typeof note === 'string' ? note : '',
    notes: destination.notes ?? '',
    priorityOrder: destination.priorityOrder,
    isActive: destination.isActive,
  };
}

function commaSeparatedValues(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export default function FollowupDestinationsTab() {
  const [organizations, setOrganizations] = useState<OrgSummary[]>([]);
  const [orgId, setOrgId] = useState('');
  const [destinations, setDestinations] = useState<FollowupDestination[]>([]);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [loading, setLoading] = useState(true);
  const [loadingDestinations, setLoadingDestinations] = useState(false);
  const [busy, setBusy] = useState<string | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadOrganizations = useCallback(async () => {
    try {
      const response = await apiFetch('/api/admin/organizations');
      const activeOrganizations: OrgSummary[] = (response.organizations ?? []).filter(
        (organization: OrgSummary) => organization.isActive !== false
      );
      setOrganizations(activeOrganizations);
      setOrgId((current) => current || activeOrganizations[0]?.id || '');
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load organizations');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDestinations = useCallback(async (organizationId: string) => {
    if (!organizationId) {
      setDestinations([]);
      return;
    }
    setLoadingDestinations(true);
    try {
      const response = await listFollowupDestinations(organizationId);
      setDestinations(response.destinations ?? []);
      setEditing(null);
      setError(null);
    } catch (err) {
      setDestinations([]);
      setError(err instanceof Error ? err.message : 'Failed to load follow-up destinations');
    } finally {
      setLoadingDestinations(false);
    }
  }, []);

  useEffect(() => {
    void loadOrganizations();
  }, [loadOrganizations]);

  useEffect(() => {
    void loadDestinations(orgId);
  }, [loadDestinations, orgId]);

  const activeCount = useMemo(
    () => destinations.filter((destination) => destination.isActive).length,
    [destinations]
  );

  const startAdd = () => {
    setDraft({ ...EMPTY_DRAFT });
    setEditing('new');
    setError(null);
    setNotice(null);
  };

  const startEdit = (destination: FollowupDestination) => {
    setDraft(draftFrom(destination));
    setEditing(destination.id);
    setError(null);
    setNotice(null);
  };

  const save = async () => {
    if (!orgId || !editing) return;
    const body: FollowupDestinationInput = {
      kind: draft.kind,
      label: draft.label,
      schedulingMode: draft.schedulingMode,
      specialties: commaSeparatedValues(draft.specialtiesText),
      payerClasses: draft.payerClasses,
      phone: draft.phone || null,
      address: draft.address || null,
      availabilityHours: draft.hoursText ? { note: draft.hoursText } : {},
      notes: draft.notes || null,
      priorityOrder: draft.priorityOrder,
      isActive: draft.isActive,
    };

    setBusy(editing);
    setError(null);
    setNotice(null);
    try {
      if (editing === 'new') await createFollowupDestination(orgId, body);
      else await updateFollowupDestination(orgId, editing, body);
      await loadDestinations(orgId);
      setNotice(`${body.label.trim() || 'Destination'} saved.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save follow-up destination');
    } finally {
      setBusy(null);
    }
  };

  const toggleActive = async (destination: FollowupDestination) => {
    setBusy(destination.id);
    setError(null);
    setNotice(null);
    try {
      if (destination.isActive) await deactivateFollowupDestination(orgId, destination.id);
      else await updateFollowupDestination(orgId, destination.id, { isActive: true });
      await loadDestinations(orgId);
      setNotice(`${destination.label} ${destination.isActive ? 'deactivated' : 'reactivated'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update follow-up destination');
    } finally {
      setBusy(null);
    }
  };

  const togglePayerClass = (payerClass: FollowupDestinationPayerClass) => {
    setDraft((current) => ({
      ...current,
      payerClasses: current.payerClasses.includes(payerClass)
        ? current.payerClasses.filter((value) => value !== payerClass)
        : [...current.payerClasses, payerClass],
    }));
  };

  const renderForm = () => (
    <div className="mt-5 grid grid-cols-1 gap-4 border-t border-[var(--cc-line)] pt-5 md:grid-cols-2">
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
        Destination kind
        <select
          value={draft.kind}
          onChange={(event) => setDraft((current) => ({ ...current, kind: event.target.value as FollowupDestinationKind }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        >
          {KIND_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
        Site label
        <input
          value={draft.label}
          maxLength={120}
          onChange={(event) => setDraft((current) => ({ ...current, label: event.target.value }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        />
      </label>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
        Scheduling mode
        <select
          value={draft.schedulingMode}
          onChange={(event) => setDraft((current) => ({ ...current, schedulingMode: event.target.value as FollowupDestinationSchedulingMode }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        >
          {SCHEDULING_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
        Priority order
        <input
          type="number"
          min={0}
          max={1000}
          value={draft.priorityOrder}
          onChange={(event) => setDraft((current) => ({ ...current, priorityOrder: Number(event.target.value) }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        />
      </label>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)] md:col-span-2">
        Specialties (comma-separated)
        <input
          value={draft.specialtiesText}
          onChange={(event) => setDraft((current) => ({ ...current, specialtiesText: event.target.value }))}
          placeholder="Cardiology, Pulmonology"
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        />
      </label>
      <fieldset className="md:col-span-2">
        <legend className="text-[13px] font-medium text-[var(--cc-ink-soft)]">Accepted payer classes</legend>
        <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
          {PAYER_OPTIONS.map((option) => (
            <label key={option.value} className="inline-flex items-center gap-2 text-sm text-[var(--cc-ink)]">
              <input
                type="checkbox"
                checked={draft.payerClasses.includes(option.value)}
                onChange={() => togglePayerClass(option.value)}
              />
              {option.label}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
        Phone
        <input
          type="tel"
          value={draft.phone}
          onChange={(event) => setDraft((current) => ({ ...current, phone: event.target.value }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        />
      </label>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)]">
        Address
        <input
          value={draft.address}
          maxLength={500}
          onChange={(event) => setDraft((current) => ({ ...current, address: event.target.value }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        />
      </label>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)] md:col-span-2">
        Availability (free text, e.g. “Mon–Fri 8am–5pm ET”)
        <input
          value={draft.hoursText}
          onChange={(event) => setDraft((current) => ({ ...current, hoursText: event.target.value }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        />
      </label>
      <label className="text-[13px] font-medium text-[var(--cc-ink-soft)] md:col-span-2">
        Notes
        <textarea
          value={draft.notes}
          maxLength={2000}
          rows={3}
          onChange={(event) => setDraft((current) => ({ ...current, notes: event.target.value }))}
          className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
        />
      </label>
      <label className="inline-flex items-center gap-2 text-sm font-medium text-[var(--cc-ink)]">
        <input
          type="checkbox"
          checked={draft.isActive}
          onChange={(event) => setDraft((current) => ({ ...current, isActive: event.target.checked }))}
        />
        Active destination
      </label>
      <div className="flex justify-end gap-2 md:col-span-2">
        <button type="button" className="cc-btn" onClick={() => setEditing(null)}>Cancel</button>
        <button type="button" className="cc-btn cc-btn--primary" disabled={busy === editing} onClick={() => void save()}>
          {busy === editing ? 'Saving…' : 'Save destination'}
        </button>
      </div>
    </div>
  );

  if (loading) {
    return <div className="cc-card p-8" aria-label="Loading follow-up destinations"><Spinner /></div>;
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="cc-banner cc-banner--error" role="alert">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      {notice && <div className="cc-banner cc-banner--ok" role="status">{notice}</div>}

      <div className="cc-card p-5 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0" style={{ flexBasis: '100%' }}>
            <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
              Follow-up destinations
            </h3>
            <p className="mt-1 max-w-[95ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
              Configure the clinics and support services available for payer-aware post-discharge follow-up routing.
            </p>
          </div>
          <label className="text-sm font-medium text-[var(--cc-ink-soft)]">
            Organization{' '}
            <select
              value={orgId}
              onChange={(event) => setOrgId(event.target.value)}
              className="ml-1 rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
            >
              {organizations.map((organization) => (
                <option key={organization.id} value={organization.id}>{organization.name}</option>
              ))}
            </select>
          </label>
          <div className="flex items-center gap-3 pb-1">
            <p className="cc-eyebrow">
              <span className="cc-mono">{activeCount}</span> active · <span className="cc-mono">{destinations.length}</span> total
            </p>
            <button type="button" className="cc-btn cc-btn--primary cc-btn--sm" disabled={!orgId || editing === 'new'} onClick={startAdd}>
              <Plus size={15} /> Add destination
            </button>
          </div>
        </div>
      </div>

      {editing === 'new' && <div className="cc-card p-5" style={{ outline: '2px solid var(--cc-sky-deep)', outlineOffset: -1 }}>
        <p className="text-base font-semibold text-[var(--cc-slate)]">New destination</p>
        {renderForm()}
      </div>}

      {loadingDestinations ? (
        <div className="cc-card p-8" aria-label="Loading organization destinations"><Spinner /></div>
      ) : (
        <div className="space-y-3">
          {destinations.map((destination) => {
            const isEditing = editing === destination.id;
            const hours = (destination.availabilityHours as { note?: unknown } | undefined)?.note;
            return (
              <div
                key={destination.id}
                className="cc-card p-5"
                style={isEditing ? { outline: '2px solid var(--cc-sky-deep)', outlineOffset: -1 } : undefined}
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 flex-1" style={{ flexBasis: 360 }}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex rounded-full bg-[#E8F1FA] px-2.5 py-1 text-xs font-semibold text-[#4E7BA6]">
                        {KIND_LABELS[destination.kind]}
                      </span>
                      <p className="min-w-0 truncate text-base font-semibold text-[var(--cc-slate)]">{destination.label}</p>
                      <span
                        className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${
                          destination.isActive ? 'bg-[#E5F0EA] text-[#4E8C73]' : 'bg-[#f3f4f6] text-[var(--cc-ink-soft)]'
                        }`}
                      >
                        {destination.isActive ? 'Active' : 'Inactive'}
                      </span>
                    </div>
                    <p className="mt-2 text-[13px] text-[var(--cc-ink-soft)]">
                      {SCHEDULING_LABELS[destination.schedulingMode]}
                      {destination.phone ? ` · ${destination.phone}` : ''}
                      {destination.address ? ` · ${destination.address}` : ''}
                      {typeof hours === 'string' && hours ? ` · ${hours}` : ''}
                    </p>
                    {(destination.specialties.length > 0 || destination.payerClasses.length > 0) && (
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {destination.specialties.map((specialty) => (
                          <span key={`specialty-${specialty}`} className="rounded-full bg-[#F8EADB] px-2.5 py-1 text-xs font-medium text-[#B57A43]">{specialty}</span>
                        ))}
                        {destination.payerClasses.map((payerClass) => (
                          <span key={`payer-${payerClass}`} className="rounded-full bg-[#f3f4f6] px-2.5 py-1 text-xs font-medium text-[var(--cc-ink-soft)]">{payerClass}</span>
                        ))}
                      </div>
                    )}
                    {destination.notes && <p className="mt-3 text-[13px] leading-relaxed text-[var(--cc-ink-soft)]">{destination.notes}</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button type="button" className="cc-btn cc-btn--sm" onClick={() => isEditing ? setEditing(null) : startEdit(destination)}>
                      {isEditing ? 'Close' : 'Edit'}
                    </button>
                    <button
                      type="button"
                      className={destination.isActive ? 'cc-btn cc-btn--sm' : 'cc-btn cc-btn--sm cc-btn--sky'}
                      disabled={busy === destination.id}
                      onClick={() => void toggleActive(destination)}
                    >
                      {busy === destination.id ? 'Saving…' : destination.isActive ? 'Deactivate' : 'Reactivate'}
                    </button>
                  </div>
                </div>
                {isEditing && renderForm()}
              </div>
            );
          })}
          {destinations.length === 0 && !error && (
            <div className="cc-card p-8 text-center text-sm text-[var(--cc-ink-soft)]">
              No follow-up destinations are configured for this organization yet.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
