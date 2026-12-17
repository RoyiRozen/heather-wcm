import { cloneElement, useEffect, useId, useState, type FormEvent, type ReactElement } from 'react';
import { CalendarCheck, CheckCircle2, ChevronDown, HeartHandshake, History, Pill, Route, Truck } from 'lucide-react';
import {
  NAVIGATION_OUTCOMES, NAVIGATION_STATUSES, validateNavigationOutcome,
  type NavigationOutcomeInput, type NavigationOutcomeRecord, type NavigationOutcomeStatus,
} from '../../../../../../packages/common/src/navigation-outcomes';
import { getNavigationHistory, getNavigationOutcomes, saveNavigationOutcome } from '../../lib/patient-navigation';

const LABELS: Record<NavigationOutcomeStatus, string> = {
  not_started: 'Not started', in_progress: 'In progress', blocked: 'Blocked', verified: 'Verified', not_needed: 'Not needed',
};
const ICONS = { appointment: CalendarCheck, medications: Pill, transportation: Truck, services: HeartHandshake, clinical_handoff: Route };
const inputClass = 'w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#AFCFF1]';
const inputStyle = { background: 'var(--cc-card, white)', borderColor: 'var(--cc-line-strong, #d6e2eb)', color: 'var(--cc-ink, #243348)' };
const buttonClass = 'rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-50';
type Definition = typeof NAVIGATION_OUTCOMES[number];

function Status({ status }: { status: NavigationOutcomeStatus }) {
  const colors = status === 'verified' ? ['#E5F0EA', '#4E8C73'] : status === 'blocked' ? ['#FBE7E0', '#D2553F'] : status === 'in_progress' ? ['#F8EADB', '#916036'] : ['#edf3f8', '#4E7BA6'];
  return <span className="shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: colors[0], color: colors[1] }}>{LABELS[status]}</span>;
}

function Field({ label, children }: { label: string; children: ReactElement<{ id?: string }> }) {
  const id = useId();
  return <div className="flex flex-col gap-1.5 text-sm"><label htmlFor={id} className="font-medium">{label}</label>{cloneElement(children, { id })}</div>;
}

function localTime(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 16);
}
function displayTime(value: string) { return new Date(value).toLocaleString(); }

function Evidence({ definition, record }: { definition: Definition; record: NavigationOutcomeRecord }) {
  return <div className="space-y-3 text-sm">
    <dl className="space-y-2">
      {definition.fields.map((field) => <div key={field.key}>
        <dt className="text-xs font-medium" style={{ color: 'var(--cc-ink-soft)' }}>{field.label}</dt>
        <dd className="whitespace-pre-wrap break-words">{record.details[field.key] || 'Not recorded'}</dd>
      </div>)}
    </dl>
    <p className="whitespace-pre-wrap break-words"><strong>{record.status === 'not_needed' ? 'Reason / evidence: ' : 'Confirmation source / evidence: '}</strong>{record.evidence || 'Not recorded'}</p>
    {record.confirmedAt && <p>Confirmed {displayTime(record.confirmedAt)}</p>}
    {record.nextStep && <p className="whitespace-pre-wrap break-words"><strong>Next action: </strong>{record.nextStep}</p>}
    <p className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>Recorded by {record.recordedByName} · {displayTime(record.recordedAt)} · Revision {record.revision}</p>
  </div>;
}

function Outcome({ patientId, definition, record, onSaved, onReload }: {
  patientId: string; definition: Definition; record?: NavigationOutcomeRecord;
  onSaved: (record: NavigationOutcomeRecord) => void; onReload: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<NavigationOutcomeRecord[] | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [draft, setDraft] = useState<NavigationOutcomeInput | null>(null);
  const Icon = ICONS[definition.key];
  const status = record?.status ?? 'not_started';
  const overdue = record?.followUpAt && Date.parse(record.followUpAt) < Date.now() && (status === 'blocked' || status === 'in_progress');

  function startEditing() {
    setError(null);
    setDraft({
      expectedRevision: record?.revision ?? 0, status: record?.status ?? 'in_progress',
      owner: record?.owner ?? '', details: record?.details ?? {}, evidence: record?.evidence ?? '',
      confirmedAt: record?.confirmedAt ?? null, nextStep: record?.nextStep ?? '', followUpAt: record?.followUpAt ?? null,
    });
    setEditing(true);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    const result = validateNavigationOutcome(definition.key, draft);
    if (result.error) { setError(result.error); return; }
    setSaving(true); setError(null);
    try {
      const { outcome } = await saveNavigationOutcome(patientId, definition.key, result.data!);
      onSaved(outcome); setEditing(false); setHistory(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save outcome. Your changes are still here.');
    } finally { setSaving(false); }
  }

  async function loadHistory() {
    if (history) { setHistory(null); return; }
    setHistoryBusy(true); setError(null);
    try { setHistory((await getNavigationHistory(patientId, definition.key)).history); }
    catch (err) { setError(err instanceof Error ? err.message : 'Unable to load history.'); }
    finally { setHistoryBusy(false); }
  }

  return <details className="group rounded-xl border bg-white/80" style={{ borderColor: 'var(--cc-line, #d6e2eb)' }}>
    <summary className="flex cursor-pointer list-none items-start gap-3 rounded-xl p-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#4E7BA6] [&::-webkit-details-marker]:hidden">
      <span className="mt-0.5 rounded-lg p-2" style={{ background: '#edf3f8', color: '#4E7BA6' }}><Icon size={18} /></span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center justify-between gap-2"><span className="text-sm font-semibold">{definition.title}</span><Status status={status} /></span>
        <span className="mt-1 block text-xs leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>{definition.description}</span>
        <span className="mt-2 block text-xs" style={{ color: overdue ? '#D2553F' : 'var(--cc-ink-soft)' }}>
          {record?.owner ? `Owner: ${record.owner}` : 'Owner not assigned'}
          {record?.followUpAt && (status === 'blocked' || status === 'in_progress') ? ` · ${overdue ? 'Overdue' : 'Follow-up'}: ${displayTime(record.followUpAt)}` : ''}
        </span>
      </span>
      <ChevronDown size={16} className="mt-2 shrink-0 transition-transform group-open:rotate-180" />
    </summary>
    <div className="space-y-4 border-t p-4" style={{ borderColor: 'var(--cc-line, #d6e2eb)' }}>
      {editing && draft ? <form onSubmit={save} className="space-y-4">
        <fieldset disabled={saving} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Status"><select className={inputClass} style={inputStyle} value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as NavigationOutcomeStatus })}>
              {NAVIGATION_STATUSES.map((value) => <option key={value} value={value}>{LABELS[value]}</option>)}
            </select></Field>
            <Field label="Responsible owner"><input className={inputClass} style={inputStyle} maxLength={4000} value={draft.owner} onChange={(e) => setDraft({ ...draft, owner: e.target.value })} required={draft.status !== 'not_started'} /></Field>
          </div>
          {definition.fields.map((field) => <Field key={field.key} label={field.label}>
            <textarea rows={2} maxLength={4000} className={inputClass} style={inputStyle} required={draft.status === 'verified'} value={draft.details[field.key] ?? ''} onChange={(e) => setDraft({ ...draft, details: { ...draft.details, [field.key]: e.target.value } })} />
          </Field>)}
          <Field label={draft.status === 'not_needed' ? 'Reason this outcome is not needed and supporting evidence' : 'Confirmation source and evidence'}>
            <textarea rows={2} maxLength={4000} className={inputClass} style={inputStyle} placeholder="Who confirmed this, how, and the reference or receipt" value={draft.evidence} onChange={(e) => setDraft({ ...draft, evidence: e.target.value })} required={draft.status === 'verified' || draft.status === 'not_needed'} />
          </Field>
          {(draft.status === 'verified' || draft.status === 'not_needed') && <Field label="Confirmed at (your local time)">
            <input type="datetime-local" className={inputClass} style={inputStyle} required value={localTime(draft.confirmedAt)} onChange={(e) => setDraft({ ...draft, confirmedAt: e.target.value ? new Date(e.target.value).toISOString() : null })} />
          </Field>}
          <Field label="Next action / barrier to resolve"><textarea rows={2} maxLength={4000} className={inputClass} style={inputStyle} value={draft.nextStep} onChange={(e) => setDraft({ ...draft, nextStep: e.target.value })} required={draft.status === 'in_progress' || draft.status === 'blocked'} /></Field>
          <Field label="Follow-up due (your local time)"><input type="datetime-local" className={inputClass} style={inputStyle} value={localTime(draft.followUpAt)} onChange={(e) => setDraft({ ...draft, followUpAt: e.target.value ? new Date(e.target.value).toISOString() : null })} required={draft.status === 'in_progress' || draft.status === 'blocked'} /></Field>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--cc-ink-soft)' }}>Save records the care team’s confirmation. Use the booking and clinical escalation workflows to arrange care or contact the team.</p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={buttonClass} style={{ background: '#4E7BA6', borderColor: '#4E7BA6', color: 'white' }}>{saving ? 'Saving…' : 'Save outcome'}</button>
            <button type="button" className={buttonClass} style={inputStyle} onClick={() => { setEditing(false); setError(null); }}>Cancel</button>
          </div>
        </fieldset>
      </form> : <>
        {record ? <Evidence definition={definition} record={record} /> : <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>No confirmation recorded. Add the current status, owner and next action.</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} style={inputStyle} onClick={startEditing}>{record ? 'Update outcome' : 'Add update'}</button>
          {record && <button type="button" className={`${buttonClass} inline-flex items-center gap-1.5`} style={inputStyle} disabled={historyBusy} onClick={loadHistory}><History size={14} />{historyBusy ? 'Loading…' : history ? 'Hide history' : 'View history'}</button>}
        </div>
      </>}
      {error && <div role="alert" className="rounded-lg p-3 text-sm" style={{ background: '#FBE7E0', color: '#a33f2e' }}>
        {error}<button type="button" className="ml-2 underline" disabled={saving} onClick={onReload}>Discard edits and reload saved version</button>
      </div>}
      {history && <div className="space-y-3"><p className="text-xs font-medium">Latest 50 updates</p>{history.map((item) => <details key={item.id} className="rounded-lg border p-3" style={{ borderColor: 'var(--cc-line)' }}>
        <summary className="cursor-pointer text-xs">{displayTime(item.recordedAt)} · {LABELS[item.status]} · {item.recordedByName}</summary>
        <div className="mt-3 space-y-2"><p className="text-sm">Owner: {item.owner || 'Not assigned'}{item.followUpAt ? ` · Follow-up: ${displayTime(item.followUpAt)}` : ''}</p><Evidence definition={definition} record={item} /></div>
      </details>)}</div>}
    </div>
  </details>;
}

function NavigationContent({ patientId }: { patientId: string }) {
  const [records, setRecords] = useState<NavigationOutcomeRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
    getNavigationOutcomes(patientId).then(({ outcomes }) => {
      if (active) { setRecords(outcomes); setLoading(false); }
    }).catch((err) => {
      if (active) { setError(err instanceof Error ? err.message : 'Unable to load outcomes.'); setLoading(false); }
    });
    return () => { active = false; };
  }, [patientId, reload]);
  const verified = records.filter((row) => row.status === 'verified').length;
  const notNeeded = records.filter((row) => row.status === 'not_needed').length;
  function reloadSaved() { setLoading(true); setError(null); setSaved(false); setReload((value) => value + 1); }
  return <section aria-label="Patient navigation outcomes" className="space-y-4" style={{ color: 'var(--cc-ink, #243348)', fontFamily: 'Poppins, Arial, sans-serif' }}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="flex items-center gap-2 text-lg font-semibold"><Route size={20} style={{ color: '#4E7BA6' }} />Navigation outcomes</h2><p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>Five outcomes. Confirmed care, with evidence for every step.</p></div>
      {!loading && !error && <span className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-semibold" style={{ background: '#E5F0EA', color: '#4E8C73' }}><CheckCircle2 size={15} />{verified} / 5 verified</span>}
    </div>
    {loading ? <p role="status" className="text-sm">Loading navigation outcomes…</p> : error ? <div role="alert" className="rounded-xl p-4 text-sm" style={{ background: '#FBE7E0', color: '#a33f2e' }}>{error}<button type="button" onClick={reloadSaved} className="ml-2 underline">Retry</button></div> : <>
      <div className="flex gap-1.5" aria-hidden="true">{NAVIGATION_OUTCOMES.map((definition) => <div key={definition.key} className="h-1.5 flex-1 rounded-full" style={{ background: records.find((row) => row.kind === definition.key)?.status === 'verified' ? '#4E8C73' : '#e1e9f0' }} />)}</div>
      {notNeeded > 0 && <p className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{notNeeded} marked not needed, with rationale; excluded from verified count.</p>}
      <p role="status" className="text-xs" style={{ color: '#4E8C73' }}>{saved ? 'Outcome saved.' : ''}</p>
      <div className="space-y-2.5">{NAVIGATION_OUTCOMES.map((definition) => <Outcome key={`${definition.key}-${reload}`} patientId={patientId} definition={definition} record={records.find((row) => row.kind === definition.key)} onReload={reloadSaved} onSaved={(record) => {
        setRecords((current) => [...current.filter((row) => row.kind !== record.kind), record]); setSaved(true);
      }} />)}</div>
    </>}
  </section>;
}

export default function PatientNavigationCard({ patientId }: { patientId: string }) {
  // A patient switch discards old requests, forms and confirmations together.
  return <NavigationContent key={patientId} patientId={patientId} />;
}
