/**
 * Admin -> Investigators (FEATURE_WEEKLY_INVESTIGATOR_REPORT).
 *
 * Who gets the weekly investigator report for a site, which patients each
 * person sees, the patient label setting, a preview of last week's e-mail,
 * "send now", per-person test e-mails and the past reports (held and failed
 * ones included). The on-call roster's 'pi' role is a separate thing (phone
 * numbers for paging) and is not touched here.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Eye, Plus, Send, X } from 'lucide-react';
import {
  apiFetch,
  buildInvestigatorReport,
  createInvestigator,
  getInvestigatorReportSettings,
  getInvestigatorReportStatus,
  listInvestigatorReports,
  listInvestigators,
  previewInvestigatorReport,
  putInvestigatorReportSettings,
  removeInvestigator,
  sendInvestigatorReport,
  sendInvestigatorTestEmail,
  updateInvestigator,
  type InvestigatorPatientGroup,
  type InvestigatorReportRunSummary,
  type InvestigatorReportStatus,
  type StudyInvestigator,
  type StudyInvestigatorInput,
} from '../../api';
import { Spinner } from '../command-center/primitives';
import {
  FULL_NAME_NOTE,
  GROUP_LABELS,
  GROUP_OPTIONS,
  HELD_BANNER,
  INVESTIGATORS_HELPER,
  INVESTIGATORS_TITLE,
  LABEL_SETTING_TITLE,
  ROLE_LABELS,
  ROLE_OPTIONS,
  TONE_STYLES,
  lastSentLabel,
  nextReportLine,
  runStatusLabel,
  weekRange,
} from '../../lib/investigators';

interface OrgSummary {
  id: string;
  name: string;
  isActive: boolean;
}

const EMPTY_DRAFT: StudyInvestigatorInput = {
  name: '',
  email: '',
  role: 'principal_investigator',
  patientGroup: 'all',
  receivesWeeklyReport: true,
};

const FIELD =
  'mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]';
const LABEL = 'text-[13px] font-medium text-[var(--cc-ink-soft)]';

function Pill({ label, tone }: ReturnType<typeof runStatusLabel>) {
  const s = TONE_STYLES[tone];
  return (
    <span className="inline-flex rounded-full px-2.5 py-1 text-xs font-semibold" style={{ color: s.color, background: s.background }}>
      {label}
    </span>
  );
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export default function InvestigatorsTab() {
  const [organizations, setOrganizations] = useState<OrgSummary[]>([]);
  const [orgId, setOrgId] = useState('');
  const [status, setStatus] = useState<InvestigatorReportStatus | null>(null);
  const [people, setPeople] = useState<StudyInvestigator[]>([]);
  const [reports, setReports] = useState<InvestigatorReportRunSummary[]>([]);
  const [label, setLabel] = useState<'initials_id' | 'full_name'>('initials_id');
  const [fullNameAvailable, setFullNameAvailable] = useState(false);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [draft, setDraft] = useState<StudyInvestigatorInput>(EMPTY_DRAFT);
  const [loading, setLoading] = useState(true);
  const [loadingOrg, setLoadingOrg] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ html: string; subject: string } | null>(null);
  const [actionGroup, setActionGroup] = useState<InvestigatorPatientGroup>('all');
  const [confirmSend, setConfirmSend] = useState(false);

  const tz = status?.timezone ?? 'America/New_York';

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [orgResponse, statusResponse] = await Promise.all([
          apiFetch('/api/admin/organizations'),
          getInvestigatorReportStatus(),
        ]);
        if (cancelled) return;
        const active: OrgSummary[] = (orgResponse.organizations ?? []).filter((o: OrgSummary) => o.isActive !== false);
        setOrganizations(active);
        setOrgId((current) => current || active[0]?.id || '');
        setStatus(statusResponse);
      } catch (err) {
        if (!cancelled) setError(errorText(err, 'Failed to load investigators'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadOrg = useCallback(async (organizationId: string) => {
    if (!organizationId) return;
    setLoadingOrg(true);
    try {
      const [list, settings, runs] = await Promise.all([
        listInvestigators(organizationId),
        getInvestigatorReportSettings(organizationId),
        listInvestigatorReports(organizationId),
      ]);
      setPeople(list.investigators ?? []);
      setLabel(settings.patientLabel);
      setFullNameAvailable(settings.fullNameAvailable);
      setReports(runs.reports ?? []);
      setEditing(null);
      setError(null);
    } catch (err) {
      setError(errorText(err, 'Failed to load investigators'));
    } finally {
      setLoadingOrg(false);
    }
  }, []);

  useEffect(() => {
    void loadOrg(orgId);
  }, [loadOrg, orgId]);

  const groupsWithRecipients = useMemo(() => {
    const set = new Set(people.filter((p) => p.isActive && p.receivesWeeklyReport).map((p) => p.patientGroup));
    return GROUP_OPTIONS.filter((g) => set.has(g.value));
  }, [people]);

  useEffect(() => {
    if (groupsWithRecipients.length && !groupsWithRecipients.some((g) => g.value === actionGroup)) {
      setActionGroup(groupsWithRecipients[0].value);
    }
  }, [groupsWithRecipients, actionGroup]);

  const recipientsFor = (group: InvestigatorPatientGroup) =>
    people.filter((p) => p.isActive && p.receivesWeeklyReport && p.patientGroup === group);

  const lastWeekRun = (group: InvestigatorPatientGroup) =>
    status ? reports.find((r) => r.patientGroup === group && new Date(r.weekStart).getTime() === new Date(status.lastWeek.start).getTime()) : undefined;

  const startAdd = () => {
    setDraft({ ...EMPTY_DRAFT });
    setEditing('new');
    setError(null);
    setNotice(null);
  };

  const startEdit = (person: StudyInvestigator) => {
    setDraft({
      name: person.name,
      email: person.email,
      role: person.role,
      patientGroup: person.patientGroup,
      receivesWeeklyReport: person.receivesWeeklyReport,
    });
    setEditing(person.id);
    setError(null);
    setNotice(null);
  };

  const save = async () => {
    if (!orgId || !editing) return;
    setBusy(editing);
    setError(null);
    setNotice(null);
    try {
      if (editing === 'new') await createInvestigator(orgId, draft);
      else await updateInvestigator(editing, draft);
      await loadOrg(orgId);
      setNotice(`${draft.name.trim() || 'Investigator'} saved.`);
    } catch (err) {
      setError(errorText(err, 'Failed to save the investigator'));
    } finally {
      setBusy(null);
    }
  };

  const toggleReport = async (person: StudyInvestigator) => {
    setBusy(person.id);
    setError(null);
    setNotice(null);
    try {
      await updateInvestigator(person.id, { receivesWeeklyReport: !person.receivesWeeklyReport });
      await loadOrg(orgId);
    } catch (err) {
      setError(errorText(err, 'Failed to update the investigator'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (person: StudyInvestigator) => {
    if (!window.confirm(`Remove ${person.name} from the weekly report list?`)) return;
    setBusy(person.id);
    setError(null);
    setNotice(null);
    try {
      await removeInvestigator(person.id);
      await loadOrg(orgId);
      setNotice(`${person.name} removed.`);
    } catch (err) {
      setError(errorText(err, 'Failed to remove the investigator'));
    } finally {
      setBusy(null);
    }
  };

  const testEmail = async (person: StudyInvestigator) => {
    setBusy(`test:${person.id}`);
    setError(null);
    setNotice(null);
    try {
      await sendInvestigatorTestEmail(person.id);
      setNotice(`Test email sent to ${person.email}.`);
    } catch (err) {
      setError(errorText(err, 'Failed to send the test email'));
    } finally {
      setBusy(null);
    }
  };

  const saveLabel = async (next: 'initials_id' | 'full_name') => {
    setBusy('label');
    setError(null);
    setNotice(null);
    try {
      await putInvestigatorReportSettings(orgId, next);
      setLabel(next);
    } catch (err) {
      setError(errorText(err, 'Failed to save the setting'));
    } finally {
      setBusy(null);
    }
  };

  /** Last week's run for the chosen group, built (without sending) if it does not exist yet. */
  const ensureLastWeekRun = async (group: InvestigatorPatientGroup): Promise<string> => {
    const existing = lastWeekRun(group);
    if (existing && existing.status !== 'building') return existing.id;
    const built = await buildInvestigatorReport(orgId, group);
    await loadOrg(orgId);
    return built.report.id;
  };

  const openPreview = async () => {
    setBusy('preview');
    setError(null);
    setNotice(null);
    try {
      const runId = await ensureLastWeekRun(actionGroup);
      setPreview(await previewInvestigatorReport(runId));
    } catch (err) {
      setError(errorText(err, 'Failed to build the preview'));
    } finally {
      setBusy(null);
    }
  };

  const previewRun = async (runId: string) => {
    setBusy(`preview:${runId}`);
    setError(null);
    try {
      setPreview(await previewInvestigatorReport(runId));
    } catch (err) {
      setError(errorText(err, 'Failed to load the preview'));
    } finally {
      setBusy(null);
    }
  };

  const sendNow = async () => {
    setConfirmSend(false);
    setBusy('send');
    setError(null);
    setNotice(null);
    try {
      const runId = await ensureLastWeekRun(actionGroup);
      const out = await sendInvestigatorReport(runId);
      await loadOrg(orgId);
      setNotice(
        `Sent ${out.result.sent}, failed ${out.result.failed}, skipped ${out.result.skipped}. Status: ${
          runStatusLabel({ status: out.result.status, heldReason: null }).label
        }.`
      );
    } catch (err) {
      setError(errorText(err, 'Failed to send the report'));
      await loadOrg(orgId);
    } finally {
      setBusy(null);
    }
  };

  const renderForm = () => (
    <div className="mt-5 grid grid-cols-1 gap-4 border-t border-[var(--cc-line)] pt-5 md:grid-cols-2">
      <label className={LABEL}>
        Name
        <input
          value={draft.name}
          maxLength={120}
          onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
          className={FIELD}
        />
      </label>
      <label className={LABEL}>
        Investigator&apos;s email
        <input
          type="email"
          value={draft.email}
          maxLength={254}
          onChange={(e) => setDraft((d) => ({ ...d, email: e.target.value }))}
          className={FIELD}
        />
      </label>
      <label className={LABEL}>
        Role
        <select value={draft.role} onChange={(e) => setDraft((d) => ({ ...d, role: e.target.value as StudyInvestigatorInput['role'] }))} className={FIELD}>
          {ROLE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label className={LABEL}>
        Patients
        <select
          value={draft.patientGroup}
          onChange={(e) => setDraft((d) => ({ ...d, patientGroup: e.target.value as InvestigatorPatientGroup }))}
          className={FIELD}
        >
          {GROUP_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label className="inline-flex items-center gap-2 text-sm font-medium text-[var(--cc-ink)] md:col-span-2">
        <input
          type="checkbox"
          checked={draft.receivesWeeklyReport}
          onChange={(e) => setDraft((d) => ({ ...d, receivesWeeklyReport: e.target.checked }))}
        />
        Send the weekly report
      </label>
      <div className="flex justify-end gap-2 md:col-span-2">
        <button type="button" className="cc-btn" onClick={() => setEditing(null)}>
          Cancel
        </button>
        <button type="button" className="cc-btn cc-btn--primary" disabled={busy === editing} onClick={() => void save()}>
          {busy === editing ? 'Saving…' : 'Save investigator'}
        </button>
      </div>
    </div>
  );

  if (loading) {
    return (
      <div className="cc-card p-8" aria-label="Loading investigators">
        <Spinner />
      </div>
    );
  }

  const confirmRecipients = recipientsFor(actionGroup);

  return (
    <div className="space-y-6">
      {error && (
        <div className="cc-banner cc-banner--error" role="alert">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      {notice && (
        <div className="cc-banner cc-banner--ok" role="status">
          {notice}
        </div>
      )}
      {status && !status.sendingAllowed && (
        <div className="cc-banner cc-banner--warn" role="status">
          <span className="min-w-0 break-words">{HELD_BANNER}</span>
        </div>
      )}
      {status?.sendOnlyToActive && (
        <div className="cc-banner cc-banner--info" role="status">
          Test mode: only the addresses on the send list get email. Everyone else is recorded as skipped.
        </div>
      )}

      <div className="cc-card p-5 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0" style={{ flexBasis: '100%' }}>
            <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
              {INVESTIGATORS_TITLE}
            </h3>
            <p className="mt-1 max-w-[95ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">{INVESTIGATORS_HELPER}</p>
            {status && <p className="mt-2 text-sm font-medium text-[#4E7BA6]">{nextReportLine(status)}</p>}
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
          <button type="button" className="cc-btn cc-btn--primary cc-btn--sm" disabled={!orgId || editing === 'new'} onClick={startAdd}>
            <Plus size={15} /> Add investigator
          </button>
        </div>
      </div>

      {editing === 'new' && (
        <div className="cc-card p-5" style={{ outline: '2px solid var(--cc-sky-deep)', outlineOffset: -1 }}>
          <p className="text-base font-semibold text-[var(--cc-slate)]">New investigator</p>
          {renderForm()}
        </div>
      )}

      {loadingOrg ? (
        <div className="cc-card p-8" aria-label="Loading organization investigators">
          <Spinner />
        </div>
      ) : (
        <>
          <div className="cc-card p-0">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-sm">
                <thead>
                  <tr className="border-b border-[var(--cc-line)] text-[12px] uppercase tracking-wide text-[var(--cc-ink-soft)]">
                    <th className="px-4 py-3 font-semibold">Name</th>
                    <th className="px-4 py-3 font-semibold">Investigator&apos;s email</th>
                    <th className="px-4 py-3 font-semibold">Role</th>
                    <th className="px-4 py-3 font-semibold">Patients</th>
                    <th className="px-4 py-3 font-semibold">Weekly report</th>
                    <th className="px-4 py-3 font-semibold">Last sent</th>
                    <th className="px-4 py-3" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {people.map((person) => {
                    const isEditing = editing === person.id;
                    return (
                      <tr
                        key={person.id}
                        className="border-b border-[var(--cc-line)] align-top last:border-b-0"
                        style={isEditing ? { outline: '2px solid var(--cc-sky-deep)', outlineOffset: -2 } : undefined}
                      >
                        <td className="px-4 py-3 font-semibold text-[var(--cc-slate)]">
                          {person.name}
                          {isEditing && renderForm()}
                        </td>
                        <td className="px-4 py-3 text-[var(--cc-ink)]">{person.email}</td>
                        <td className="px-4 py-3 text-[var(--cc-ink-soft)]">{ROLE_LABELS[person.role]}</td>
                        <td className="px-4 py-3 text-[var(--cc-ink-soft)]">{GROUP_LABELS[person.patientGroup]}</td>
                        <td className="px-4 py-3">
                          <label className="inline-flex items-center gap-2 text-[var(--cc-ink)]">
                            <input
                              type="checkbox"
                              checked={person.receivesWeeklyReport}
                              disabled={busy === person.id}
                              onChange={() => void toggleReport(person)}
                              aria-label={`Weekly report for ${person.name}`}
                            />
                            {person.receivesWeeklyReport ? 'On' : 'Off'}
                          </label>
                        </td>
                        <td className="px-4 py-3 text-[var(--cc-ink-soft)]">{lastSentLabel(person.lastDelivery, tz)}</td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap justify-end gap-2">
                            <button type="button" className="cc-btn cc-btn--sm" onClick={() => (isEditing ? setEditing(null) : startEdit(person))}>
                              {isEditing ? 'Close' : 'Edit'}
                            </button>
                            <button
                              type="button"
                              className="cc-btn cc-btn--sm"
                              disabled={busy === `test:${person.id}`}
                              onClick={() => void testEmail(person)}
                            >
                              {busy === `test:${person.id}` ? 'Sending…' : 'Send test email'}
                            </button>
                            <button type="button" className="cc-btn cc-btn--sm" disabled={busy === person.id} onClick={() => void remove(person)}>
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {people.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-sm text-[var(--cc-ink-soft)]">
                        No investigators for this organization yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="cc-card p-5 sm:p-6">
            <fieldset>
              <legend className="text-[15px] font-semibold text-[var(--cc-slate)]">{LABEL_SETTING_TITLE}</legend>
              <div className="mt-3 flex flex-col gap-2">
                <label className="inline-flex items-center gap-2 text-sm text-[var(--cc-ink)]">
                  <input
                    type="radio"
                    name="patient-label"
                    checked={label === 'initials_id'}
                    disabled={busy === 'label'}
                    onChange={() => void saveLabel('initials_id')}
                  />
                  Initials and ID (recommended)
                </label>
                <label className="inline-flex items-center gap-2 text-sm text-[var(--cc-ink)]" style={{ opacity: fullNameAvailable ? 1 : 0.6 }}>
                  <input
                    type="radio"
                    name="patient-label"
                    checked={label === 'full_name'}
                    disabled={!fullNameAvailable || busy === 'label'}
                    onChange={() => void saveLabel('full_name')}
                  />
                  Full name
                </label>
                {!fullNameAvailable && <p className="text-[13px] text-[var(--cc-ink-soft)]">{FULL_NAME_NOTE}</p>}
              </div>
            </fieldset>
          </div>

          <div className="cc-card p-5 sm:p-6">
            <div className="flex flex-wrap items-end gap-3">
              <label className="text-sm font-medium text-[var(--cc-ink-soft)]">
                Report for{' '}
                <select
                  value={actionGroup}
                  onChange={(e) => setActionGroup(e.target.value as InvestigatorPatientGroup)}
                  className="ml-1 rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
                >
                  {(groupsWithRecipients.length ? groupsWithRecipients : GROUP_OPTIONS).map((g) => (
                    <option key={g.value} value={g.value}>
                      {g.label}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className="cc-btn cc-btn--sm" disabled={!orgId || busy === 'preview'} onClick={() => void openPreview()}>
                <Eye size={15} /> {busy === 'preview' ? 'Building…' : 'Preview last week'}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn--primary cc-btn--sm"
                disabled={!orgId || busy === 'send' || !status?.sendingAllowed || confirmRecipients.length === 0}
                onClick={() => setConfirmSend(true)}
              >
                <Send size={15} /> {busy === 'send' ? 'Sending…' : "Send last week's report now"}
              </button>
            </div>
            {confirmSend && (
              <div className="mt-4 rounded-xl border border-[var(--cc-line-strong)] bg-white p-4" role="dialog" aria-label="Confirm send">
                <p className="text-sm font-semibold text-[var(--cc-slate)]">
                  Send last week&apos;s {GROUP_LABELS[actionGroup]} report to these people?
                </p>
                <ul className="mt-2 list-disc pl-5 text-sm text-[var(--cc-ink)]">
                  {confirmRecipients.map((p) => (
                    <li key={p.id}>
                      {p.name} ({p.email})
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-[13px] text-[var(--cc-ink-soft)]">People who already received it are not sent a second copy.</p>
                <div className="mt-3 flex justify-end gap-2">
                  <button type="button" className="cc-btn cc-btn--sm" onClick={() => setConfirmSend(false)}>
                    Cancel
                  </button>
                  <button type="button" className="cc-btn cc-btn--primary cc-btn--sm" onClick={() => void sendNow()}>
                    Send now
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="cc-card p-5 sm:p-6">
            <p className="text-[15px] font-semibold text-[var(--cc-slate)]">Past reports</p>
            <div className="mt-3 space-y-2">
              {reports.map((run) => (
                <div key={run.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--cc-line)] px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-[var(--cc-slate)]">
                      {weekRange(run.weekStart, run.weekEnd, run.timezone)} · {GROUP_LABELS[run.patientGroup]}
                    </p>
                    <p className="mt-0.5 text-[13px] text-[var(--cc-ink-soft)]">
                      {run.patientCount} {run.patientCount === 1 ? 'patient' : 'patients'} · sent {run.sent} · failed {run.failed} · skipped {run.skipped}
                      {run.sentAt ? ` · sent ${new Date(run.sentAt).toLocaleString('en-US', { timeZone: run.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Pill {...runStatusLabel(run)} />
                    {run.status !== 'building' && (
                      <button type="button" className="cc-btn cc-btn--sm" disabled={busy === `preview:${run.id}`} onClick={() => void previewRun(run.id)}>
                        Preview
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {reports.length === 0 && <p className="text-sm text-[var(--cc-ink-soft)]">No reports yet.</p>}
            </div>
          </div>
        </>
      )}

      {preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Report preview"
          onClick={() => setPreview(null)}
        >
          <div className="flex h-[88vh] w-full max-w-[820px] flex-col overflow-hidden rounded-2xl bg-white" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-3 border-b border-[var(--cc-line)] px-4 py-3">
              <p className="min-w-0 truncate text-sm font-semibold text-[var(--cc-slate)]">{preview.subject}</p>
              <button type="button" className="cc-btn cc-btn--sm" onClick={() => setPreview(null)} aria-label="Close preview">
                <X size={15} />
              </button>
            </div>
            <iframe title="Weekly report preview" sandbox="" srcDoc={preview.html} className="h-full w-full border-0" />
          </div>
        </div>
      )}
    </div>
  );
}
