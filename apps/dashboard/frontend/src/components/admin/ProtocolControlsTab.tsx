/**
 * Admin → Protocol controls.
 *
 * Selective and per-org control over Heather's outbound calls and texts (the
 * one-press "Stop all" lives on the console above — OutreachKillSwitch — and
 * is mirrored here as a banner while it is on).
 *
 * Every automated call/SMS is a scheduled touchpoint on a patient protocol and
 * only ACTIVE protocols fire, so:
 *   • Patient list  → tick patients, then Stop / Resume / Cancel just those.
 *   • Pause all     → every active protocol in scope → paused.
 *   • Resume        → the protocols the bulk pause flipped go back to active
 *                     (optionally every paused protocol, incl. ones clinicians
 *                     paused individually).
 *   • Cancel all    → every active + paused protocol in scope ends; pending
 *                     touchpoints are cancelled. Irreversible — typed phrase.
 *   • Stop all outreach (ticked patients) → the per-patient stop from the
 *                     patient profile: their protocols are cancelled and
 *                     nothing may call, text or schedule them until an admin
 *                     allows outreach again from the "Outreach stopped" list.
 *
 * Talks to /api/admin/protocol-controls/* (requireAdmin) and, to allow a
 * stopped patient again, /api/patients/:id/outreach-stop/resume (requireAdmin).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, PauseCircle, PlayCircle, OctagonX, RefreshCw, Search, Users, X } from 'lucide-react';
import { apiFetch } from '../../api';
import { Spinner } from '../command-center/primitives';
import type { OutreachHold } from './OutreachKillSwitch';

interface OrgSummary {
  id: string;
  name: string;
  isActive: boolean;
}

interface LastAction {
  action: 'pause' | 'resume' | 'cancel' | 'stop_all' | 'resume_all';
  at: string;
  byUserId: string | null;
  byName: string | null;
  organizationId: string | null;
  count: number;
  reason?: string;
}

interface Summary {
  active: number;
  paused: number;
  pendingTouchpoints: number;
  bulkPaused: number;
  lastAction: LastAction | null;
  hold: OutreachHold | null;
}

interface ProtocolRow {
  protocolId: string;
  status: 'active' | 'paused';
  startDate: string;
  patientId: string;
  firstName: string | null;
  lastName: string | null;
  phone: string;
  organizationId: string | null;
  templateName: string;
  pendingTouchpoints: number;
  nextTouchpointAt: string | null;
  nextTouchpointChannel: string | null;
}

/** One patient whose outreach an admin stopped (GET /stopped-patients). */
interface StoppedPatientRow {
  patientId: string;
  firstName: string | null;
  lastName: string | null;
  organizationId: string | null;
  stop: {
    id: string;
    stoppedAt: string;
    stoppedByName: string | null;
    reason: string | null;
    cancelledProtocols: number;
  };
}

const CANCEL_PHRASE = 'CANCEL ALL PROTOCOLS';

type Confirming = null | 'pause' | 'resume' | 'cancel' | 'cancel_selected' | 'stop_outreach_selected';

/** The app routes on pathname + popstate (no router), same helper as the command-center pages. */
function openPatient(patientId: string) {
  window.history.pushState({}, '', `/clinician-dashboard/patient/${patientId}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function stoppedName(r: StoppedPatientRow): string {
  return `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim() || 'Unnamed patient';
}

const ACTION_LABEL: Record<LastAction['action'], string> = {
  pause: 'Paused',
  resume: 'Resumed',
  cancel: 'Cancelled',
  stop_all: 'Stopped ALL outreach',
  resume_all: 'Resumed all outreach',
};

function patientName(r: ProtocolRow): string {
  const name = `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim();
  return name || r.phone;
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export default function ProtocolControlsTab() {
  const [organizations, setOrganizations] = useState<OrgSummary[]>([]);
  const [orgId, setOrgId] = useState<string>(''); // '' = every organization
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<Confirming>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [resumeScope, setResumeScope] = useState<'bulk' | 'all'>('bulk');
  const [reason, setReason] = useState('');
  const [cancelPhrase, setCancelPhrase] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Patient list (selective stop)
  const [rows, setRows] = useState<ProtocolRow[]>([]);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'paused'>('all');
  const [selBusy, setSelBusy] = useState<null | 'pause' | 'resume' | 'cancel' | 'stop_outreach'>(null);
  const [holdBusy, setHoldBusy] = useState(false);
  // Per-patient outreach stops (open ones only)
  const [stoppedRows, setStoppedRows] = useState<StoppedPatientRow[]>([]);
  const [resumingPatientId, setResumingPatientId] = useState<string | null>(null);

  const orgQuery = orgId ? `?organizationId=${encodeURIComponent(orgId)}` : '';
  const orgBody = orgId ? { organizationId: orgId } : {};
  const orgName = orgId ? organizations.find((o) => o.id === orgId)?.name ?? 'this organization' : 'every organization';

  const loadOrganizations = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/organizations');
      const orgs: OrgSummary[] = (res.organizations ?? []).filter((o: OrgSummary) => o.isActive !== false);
      setOrganizations(orgs);
    } catch {
      // Org list is a convenience filter; the controls still work platform-wide.
      setOrganizations([]);
    }
  }, []);

  const loadSummary = useCallback(async () => {
    try {
      const res = await apiFetch<Summary>(`/api/admin/protocol-controls/summary${orgQuery}`);
      setSummary(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load protocol summary');
    } finally {
      setLoading(false);
    }
  }, [orgQuery]);

  useEffect(() => {
    void loadOrganizations();
  }, [loadOrganizations]);

  useEffect(() => {
    setLoading(true);
    void loadSummary();
  }, [loadSummary]);

  const loadRows = useCallback(async () => {
    setRowsLoading(true);
    try {
      const res = await apiFetch<{ protocols: ProtocolRow[] }>(`/api/admin/protocol-controls/protocols${orgQuery}`);
      setRows(res.protocols ?? []);
      setSelected(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load patients');
    } finally {
      setRowsLoading(false);
    }
  }, [orgQuery]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  const loadStopped = useCallback(async () => {
    try {
      const res = await apiFetch<{ patients: StoppedPatientRow[] }>(
        `/api/admin/protocol-controls/stopped-patients${orgQuery}`
      );
      setStoppedRows(res.patients ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load patients with outreach stopped');
    }
  }, [orgQuery]);

  useEffect(() => {
    void loadStopped();
  }, [loadStopped]);

  const refreshAll = useCallback(async () => {
    await Promise.all([loadSummary(), loadRows(), loadStopped()]);
  }, [loadSummary, loadRows, loadStopped]);

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    return rows.filter((r) => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        patientName(r).toLowerCase().includes(q) ||
        (qDigits.length > 0 && r.phone.replace(/\D/g, '').includes(qDigits)) ||
        r.templateName.toLowerCase().includes(q)
      );
    });
  }, [rows, search, statusFilter]);

  const selectedRows = useMemo(() => rows.filter((r) => selected.has(r.protocolId)), [rows, selected]);
  const selectedActive = selectedRows.filter((r) => r.status === 'active').length;
  const selectedPaused = selectedRows.filter((r) => r.status === 'paused').length;
  // A patient with two protocols is two rows; the outreach stop is per patient.
  const selectedPatients = useMemo(() => {
    const byId = new Map<string, ProtocolRow>();
    for (const r of selectedRows) if (!byId.has(r.patientId)) byId.set(r.patientId, r);
    return Array.from(byId.values());
  }, [selectedRows]);
  const allVisibleSelected = visibleRows.length > 0 && visibleRows.every((r) => selected.has(r.protocolId));

  const toggleRow = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleAllVisible = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) visibleRows.forEach((r) => next.delete(r.protocolId));
      else visibleRows.forEach((r) => next.add(r.protocolId));
      return next;
    });

  const runSelected = async (action: 'pause' | 'resume' | 'cancel') => {
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    setSelBusy(action);
    setNotice(null);
    setError(null);
    try {
      const body: Record<string, unknown> = { protocolIds: ids };
      if (action === 'cancel') {
        body.confirm = true;
        body.reason = reason || undefined;
      }
      const res = await apiFetch<{ paused?: number; resumed?: number; cancelled?: number; summary: Summary }>(
        `/api/admin/protocol-controls/${action}`,
        { method: 'POST', body: JSON.stringify(body) }
      );
      setSummary(res.summary);
      const n = res.paused ?? res.resumed ?? res.cancelled ?? 0;
      const verb = action === 'pause' ? 'Stopped' : action === 'resume' ? 'Resumed' : 'Cancelled';
      setNotice(`${verb} ${n} protocol${n === 1 ? '' : 's'} for the selected patient${ids.length === 1 ? '' : 's'}.`);
      setConfirming(null);
      await loadRows();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} selected protocols`);
    } finally {
      setSelBusy(null);
    }
  };

  const runStopOutreachSelected = async () => {
    const patientIds = selectedPatients.map((r) => r.patientId);
    if (patientIds.length === 0) return;
    setSelBusy('stop_outreach');
    setNotice(null);
    setError(null);
    try {
      const res = await apiFetch<{ stopped: number; failed: number; summary: Summary | null }>(
        '/api/admin/protocol-controls/patients/stop-outreach',
        { method: 'POST', body: JSON.stringify({ patientIds, confirm: true, reason: reason || undefined }) }
      );
      if (res.summary) setSummary(res.summary);
      setNotice(
        `Stopped all outreach for ${res.stopped} patient${res.stopped === 1 ? '' : 's'}.` +
          (res.failed > 0 ? ` ${res.failed} could not be stopped; try them again.` : '') +
          ' See "Outreach stopped" below.'
      );
      setConfirming(null);
      await Promise.all([loadRows(), loadStopped()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to stop outreach for the selected patients');
    } finally {
      setSelBusy(null);
    }
  };

  const allowOutreachAgain = async (row: StoppedPatientRow) => {
    setResumingPatientId(row.patientId);
    setNotice(null);
    setError(null);
    try {
      await apiFetch(`/api/patients/${row.patientId}/outreach-stop/resume`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setNotice(
        `Outreach allowed again for ${stoppedName(row)}. Nothing cancelled comes back: assign a protocol or restart the journey to start calls again.`
      );
      await loadStopped();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to allow outreach again');
    } finally {
      setResumingPatientId(null);
    }
  };

  const toggleHold = async () => {
    setHoldBusy(true);
    setError(null);
    try {
      const path = summary?.hold ? 'resume-all' : 'stop-all';
      const res = await apiFetch<{ summary: Summary }>(`/api/admin/protocol-controls/${path}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setSummary(res.summary);
      setNotice(summary?.hold ? 'Outreach resumed for everyone.' : 'ALL outreach stopped for every patient.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update outreach hold');
    } finally {
      setHoldBusy(false);
    }
  };

  const openConfirm = (which: Exclude<Confirming, null>) => {
    setNotice(null);
    setError(null);
    setReason('');
    setCancelPhrase('');
    setResumeScope('bulk');
    setConfirming(which);
  };

  const closeConfirm = () => {
    if (busy || selBusy) return;
    setConfirming(null);
  };

  const runPause = async () => {
    setBusy('pause');
    try {
      const res = await apiFetch<{ paused: number; summary: Summary }>('/api/admin/protocol-controls/pause', {
        method: 'POST',
        body: JSON.stringify({ ...orgBody, reason: reason || undefined }),
      });
      setSummary(res.summary);
      setNotice(
        res.paused === 0
          ? 'No active protocols to pause.'
          : `Paused ${res.paused} protocol${res.paused === 1 ? '' : 's'}. No calls or texts will go out until you resume.`
      );
      setConfirming(null);
      void loadRows();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to pause protocols');
    } finally {
      setBusy(null);
    }
  };

  const runResume = async () => {
    setBusy('resume');
    try {
      const res = await apiFetch<{ resumed: number; summary: Summary }>('/api/admin/protocol-controls/resume', {
        method: 'POST',
        body: JSON.stringify({ ...orgBody, scope: resumeScope }),
      });
      setSummary(res.summary);
      setNotice(
        res.resumed === 0
          ? 'Nothing to resume.'
          : `Resumed ${res.resumed} protocol${res.resumed === 1 ? '' : 's'}. Scheduled calls and texts are back on; touchpoints that came due more than 15 minutes ago are not back-filled.`
      );
      setConfirming(null);
      void loadRows();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resume protocols');
    } finally {
      setBusy(null);
    }
  };

  const runCancel = async () => {
    setBusy('cancel');
    try {
      const res = await apiFetch<{ cancelled: number; touchpointsCancelled: number; summary: Summary }>(
        '/api/admin/protocol-controls/cancel',
        {
          method: 'POST',
          body: JSON.stringify({ ...orgBody, reason: reason || undefined, confirmation: cancelPhrase }),
        }
      );
      setSummary(res.summary);
      setNotice(
        res.cancelled === 0
          ? 'No active or paused protocols to cancel.'
          : `Cancelled ${res.cancelled} protocol${res.cancelled === 1 ? '' : 's'} and ${res.touchpointsCancelled} pending touchpoint${res.touchpointsCancelled === 1 ? '' : 's'}.`
      );
      setConfirming(null);
      void loadRows();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel protocols');
    } finally {
      setBusy(null);
    }
  };

  if (loading && !summary) {
    return (
      <div className="cc-card p-8" aria-label="Loading protocol controls">
        <Spinner />
      </div>
    );
  }

  const active = summary?.active ?? 0;
  const paused = summary?.paused ?? 0;
  const pending = summary?.pendingTouchpoints ?? 0;
  const bulkPaused = summary?.bulkPaused ?? 0;
  const resumeCount = resumeScope === 'all' ? paused : bulkPaused;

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

      {/* Global hold banner (mirrors the console kill switch) */}
      <div
        className="cc-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4"
        style={summary?.hold ? { background: 'var(--cc-red)', borderColor: '#b04431', color: '#fff' } : undefined}
      >
        <div className="min-w-0 flex-1" style={{ flexBasis: 360 }}>
          <p className="flex items-center gap-2.5 text-base font-semibold" style={{ color: summary?.hold ? '#fff' : 'var(--cc-slate)' }}>
            {summary?.hold ? (
              <OctagonX size={18} className="shrink-0" />
            ) : (
              <span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: 'var(--cc-green)', boxShadow: '0 0 0 4px rgba(78,140,115,0.18)' }} />
            )}
            {summary?.hold ? 'All outreach is STOPPED' : 'Outreach is running'}
          </p>
          <p className="mt-1 text-[13px] leading-relaxed" style={{ color: summary?.hold ? 'rgba(255,255,255,0.92)' : 'var(--cc-ink-soft)' }}>
            {summary?.hold
              ? `Nothing dials or texts for any patient (since ${formatWhen(summary.hold.since)}${summary.hold.byName ? ` by ${summary.hold.byName}` : ''}${summary.hold.reason ? ` · ${summary.hold.reason}` : ''}). Selective controls below still work but take effect only after you resume.`
              : 'One press stops every automated call and text for every patient. Use the list below to stop only some patients.'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void toggleHold()}
          disabled={holdBusy || !summary}
          className={summary?.hold ? 'cc-btn shrink-0' : 'cc-btn cc-btn--danger shrink-0'}
          style={summary?.hold ? { background: '#fff', borderColor: '#fff', color: '#345c4c' } : undefined}
        >
          {summary?.hold ? <PlayCircle size={16} /> : <OctagonX size={16} />}
          {holdBusy ? 'Working…' : summary?.hold ? 'Resume all outreach' : 'Stop all calls & texts'}
        </button>
      </div>

      {/* Header + scope */}
      <div className="cc-card p-5 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0" style={{ flexBasis: '100%' }}>
            <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>Protocol controls</h3>
            <p className="mt-1 max-w-[95ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
              Every automated call and text Heather sends comes from an active patient protocol. Pause them
              all to stop outreach immediately, resume when you are ready, or cancel to end them for good.
              Inbound texts and calls from patients are still answered.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-sm font-medium text-[var(--cc-ink-soft)]">
              Scope{' '}
              <select
                value={orgId}
                onChange={(e) => setOrgId(e.target.value)}
                className="ml-1 rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
              >
                <option value="">All organizations</option>
                {organizations.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="cc-btn"
              title="Refresh counts and patient list"
            >
              <RefreshCw size={14} />
              Refresh
            </button>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] px-4 py-3.5">
            <p className="cc-eyebrow">Active protocols</p>
            <p className="cc-mono mt-1.5 text-[28px] font-semibold leading-none text-[#4E8C73]">{active.toLocaleString()}</p>
            <p className="mt-1.5 text-[13px] text-[var(--cc-ink-soft)]">These will place calls and send texts.</p>
          </div>
          <div className="rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] px-4 py-3.5">
            <p className="cc-eyebrow">Paused protocols</p>
            <p className="cc-mono mt-1.5 text-[28px] font-semibold leading-none text-[#B57A43]">{paused.toLocaleString()}</p>
            <p className="mt-1.5 text-[13px] text-[var(--cc-ink-soft)]">
              {bulkPaused > 0
                ? `${bulkPaused.toLocaleString()} paused by the last bulk pause.`
                : 'Nothing fires while paused.'}
            </p>
          </div>
          <div className="rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] px-4 py-3.5">
            <p className="cc-eyebrow">Queued touchpoints</p>
            <p className="cc-mono mt-1.5 text-[28px] font-semibold leading-none text-[#4E7BA6]">{pending.toLocaleString()}</p>
            <p className="mt-1.5 text-[13px] text-[var(--cc-ink-soft)]">Calls/texts still scheduled on active protocols.</p>
          </div>
        </div>

        {summary?.lastAction && (
          <p className="mt-4 text-[13px] text-[var(--cc-ink-soft)]">
            <span className="font-semibold text-[var(--cc-slate)]">Last bulk action:</span> {ACTION_LABEL[summary.lastAction.action]} {summary.lastAction.count.toLocaleString()}{' '}
            protocol{summary.lastAction.count === 1 ? '' : 's'}
            {summary.lastAction.byName ? ` by ${summary.lastAction.byName}` : ''} · {formatWhen(summary.lastAction.at)}
            {summary.lastAction.reason ? ` · ${summary.lastAction.reason}` : ''}
          </p>
        )}
      </div>

      {/* Actions */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <ActionCard
          icon={<PauseCircle size={18} />}
          accent="#B57A43"
          tint="#F8EADB"
          title="Pause all in scope"
          body={`Pause every active protocol for ${orgName}. Reversible. Resume whenever you're ready. (For an instant global stop use "Stop all calls & texts" above.)`}
          buttonLabel={`Pause ${active.toLocaleString()} active`}
          disabled={active === 0 || busy !== null}
          onClick={() => openConfirm('pause')}
        />
        <ActionCard
          icon={<PlayCircle size={18} />}
          accent="#4E8C73"
          tint="#E5F0EA"
          title="Resume (restart)"
          body="Put paused protocols back on schedule. By default only the ones the bulk pause stopped; protocols a clinician paused stay paused."
          buttonLabel={bulkPaused > 0 ? `Resume ${bulkPaused.toLocaleString()} paused` : 'Resume paused'}
          disabled={paused === 0 || busy !== null}
          onClick={() => openConfirm('resume')}
        />
      </div>

      {/* Patient list — selective stop */}
      <div className="cc-card overflow-hidden">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-[var(--cc-line)] p-5">
          <div className="min-w-0 flex-1" style={{ flexBasis: 420 }}>
            <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>Stop for specific patients</h3>
            <p className="mt-1 max-w-[80ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
              Tick the patients whose calls and texts should stop (or resume), then use the buttons. Each row is one
              protocol; a patient with two protocols appears twice. Stop selected pauses those protocols and can be
              resumed. Stop all outreach cancels every protocol of the ticked patients and blocks every call, text and
              planned contact for them until an admin allows outreach again.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative">
              <Search size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--cc-ink-soft)]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, phone, protocol"
                aria-label="Search name, phone, protocol"
                className="w-72 max-w-full rounded-xl border border-[var(--cc-line-strong)] bg-white py-2.5 pl-10 pr-3 text-sm text-[var(--cc-ink)]"
              />
            </label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'paused')}
              aria-label="Filter by status"
              className="rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm text-[var(--cc-ink)]"
            >
              <option value="all">Active + paused</option>
              <option value="active">Active only</option>
              <option value="paused">Paused only</option>
            </select>
          </div>
        </div>

        {/* Selection action bar */}
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--cc-line)] px-5 py-3"
          style={{ background: selected.size > 0 ? 'var(--cc-sky-bg)' : '#f8fafc' }}
        >
          <p className="text-sm font-medium text-[var(--cc-slate)]">
            {selected.size === 0
              ? `${visibleRows.length.toLocaleString()} of ${rows.length.toLocaleString()} protocols shown. Select patients to act on them`
              : `${selected.size.toLocaleString()} selected · ${selectedActive} active · ${selectedPaused} paused`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={selectedActive === 0 || selBusy !== null || busy !== null}
              onClick={() => void runSelected('pause')}
              className="cc-btn cc-btn--sm cc-btn--primary"
            >
              <PauseCircle size={14} />
              {selBusy === 'pause' ? 'Stopping…' : `Stop selected (${selectedActive})`}
            </button>
            <button
              type="button"
              disabled={selectedPaused === 0 || selBusy !== null || busy !== null}
              onClick={() => void runSelected('resume')}
              className="cc-btn cc-btn--sm"
            >
              <PlayCircle size={14} />
              {selBusy === 'resume' ? 'Resuming…' : `Resume selected (${selectedPaused})`}
            </button>
            <button
              type="button"
              disabled={selected.size === 0 || selBusy !== null || busy !== null}
              onClick={() => {
                setReason('');
                setConfirming('cancel_selected');
              }}
              className="cc-btn cc-btn--sm"
              style={{ borderColor: 'var(--cc-red)', color: 'var(--cc-red)' }}
            >
              <OctagonX size={14} />
              Cancel selected ({selected.size})
            </button>
            <button
              type="button"
              disabled={selectedPatients.length === 0 || selBusy !== null || busy !== null}
              onClick={() => {
                setReason('');
                setConfirming('stop_outreach_selected');
              }}
              className="cc-btn cc-btn--sm cc-btn--danger"
              title="Cancel their protocols and stop every call, text and planned contact until an admin allows outreach again"
            >
              <OctagonX size={14} />
              Stop all outreach ({selectedPatients.length} patient{selectedPatients.length === 1 ? '' : 's'})
            </button>
            {selected.size > 0 && (
              <button
                type="button"
                onClick={() => setSelected(new Set())}
                className="px-2 py-1.5 text-[13px] font-semibold text-[var(--cc-ink-soft)] underline-offset-2 hover:underline"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {rowsLoading && rows.length === 0 ? (
          <div className="p-8" aria-label="Loading patients">
            <Spinner />
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="cc-empty">
            <Users size={24} style={{ color: 'var(--cc-ink-faint)' }} />
            <strong>{rows.length === 0 ? 'No active or paused protocols in this scope.' : 'No patients match the search.'}</strong>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--cc-line)] bg-[#f8fafc] text-left text-xs font-semibold uppercase tracking-wider text-[var(--cc-ink-soft)]">
                  <th className="w-12 px-5 py-3">
                    <input
                      type="checkbox"
                      aria-label="Select all shown"
                      checked={allVisibleSelected}
                      onChange={toggleAllVisible}
                    />
                  </th>
                  <th className="px-3 py-3 font-semibold">Patient</th>
                  <th className="px-3 py-3 font-semibold">Protocol</th>
                  <th className="px-3 py-3 font-semibold">Status</th>
                  <th className="px-3 py-3 text-right font-semibold">Queued</th>
                  <th className="px-3 py-3 font-semibold">Next call / text</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cc-line)]">
                {visibleRows.map((r) => {
                  const checked = selected.has(r.protocolId);
                  return (
                    <tr
                      key={r.protocolId}
                      onClick={() => toggleRow(r.protocolId)}
                      className="h-14 cursor-pointer transition-colors hover:bg-[rgba(230,241,251,0.55)]"
                      style={{ background: checked ? 'var(--cc-sky-bg)' : undefined }}
                    >
                      <td className="px-5 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${patientName(r)}`}
                          checked={checked}
                          onChange={() => toggleRow(r.protocolId)}
                        />
                      </td>
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-[var(--cc-slate)]">{patientName(r)}</p>
                        <p className="cc-mono text-[13px] text-[var(--cc-ink-soft)]">{r.phone}</p>
                      </td>
                      <td className="px-3 py-2.5 text-[var(--cc-ink)]">{r.templateName}</td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${
                            r.status === 'active' ? 'bg-[#E5F0EA] text-[#345c4c]' : 'bg-[#F8EADB] text-[#774f2f]'
                          }`}
                        >
                          {r.status === 'active' ? 'Active' : 'Paused'}
                        </span>
                      </td>
                      <td className="cc-mono px-3 py-2.5 text-right text-[var(--cc-ink)]">{r.pendingTouchpoints}</td>
                      <td className="cc-mono whitespace-nowrap px-3 py-2.5 text-[var(--cc-ink-soft)]">
                        {r.nextTouchpointAt
                          ? `${r.nextTouchpointChannel === 'sms' ? 'Text' : r.nextTouchpointChannel === 'call' ? 'Call' : 'Touchpoint'} · ${formatWhen(r.nextTouchpointAt)}`
                          : 'n/a'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Patients an admin stopped outreach for. They have no live protocol, so the list above never shows them. */}
      <div className="cc-card overflow-hidden">
        <div className="border-b border-[var(--cc-line)] p-5">
          <h3 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
            Outreach stopped ({stoppedRows.length.toLocaleString()})
          </h3>
          <p className="mt-1 max-w-[80ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
            Heather does not call or text these patients, a caregiver of theirs or a clinic on their behalf, and
            nothing new can be scheduled for them. They can still text or call in. Allowing outreach again does not
            bring back what was cancelled: assign a protocol or restart the journey from the patient's page.
          </p>
        </div>
        {stoppedRows.length === 0 ? (
          <div className="cc-empty">
            <strong>No patient has outreach stopped in this scope.</strong>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--cc-line)] bg-[#f8fafc] text-left text-xs font-semibold uppercase tracking-wider text-[var(--cc-ink-soft)]">
                  <th className="px-5 py-3 font-semibold">Patient</th>
                  <th className="px-3 py-3 font-semibold">Stopped</th>
                  <th className="px-3 py-3 font-semibold">Reason</th>
                  <th className="px-3 py-3 text-right font-semibold">
                    <span className="sr-only">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cc-line)]">
                {stoppedRows.map((r) => (
                  <tr key={r.stop.id} className="h-14">
                    <td className="px-5 py-2.5">
                      <a
                        href={`/clinician-dashboard/patient/${r.patientId}`}
                        onClick={(e) => {
                          e.preventDefault();
                          openPatient(r.patientId);
                        }}
                        className="font-medium text-[var(--cc-slate)] underline-offset-2 hover:underline"
                      >
                        {stoppedName(r)}
                      </a>
                      <p className="text-[13px] text-[var(--cc-ink-soft)]">
                        {r.stop.cancelledProtocols} protocol{r.stop.cancelledProtocols === 1 ? '' : 's'} cancelled
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-[var(--cc-ink)]">
                      {formatWhen(r.stop.stoppedAt)}
                      {r.stop.stoppedByName ? (
                        <span className="block text-[13px] text-[var(--cc-ink-soft)]">by {r.stop.stoppedByName}</span>
                      ) : null}
                    </td>
                    <td className="max-w-[36ch] px-3 py-2.5 text-[var(--cc-ink-soft)]">{r.stop.reason ?? 'No reason given'}</td>
                    <td className="px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => void allowOutreachAgain(r)}
                        disabled={resumingPatientId !== null}
                        className="cc-btn cc-btn--sm"
                      >
                        <PlayCircle size={14} />
                        {resumingPatientId === r.patientId ? 'Working…' : 'Allow outreach again'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Danger zone — the irreversible bulk cancel, visually fenced off from the reversible controls */}
      <section
        aria-label="Danger zone"
        className="rounded-[18px] p-5 sm:p-6"
        style={{ border: '1.5px dashed #e39a89', background: 'rgba(251,231,224,0.45)' }}
      >
        <p className="cc-eyebrow flex items-center gap-2" style={{ color: '#8c3829' }}>
          <AlertTriangle size={14} />
          Danger zone · cannot be undone
        </p>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
          <div className="min-w-0 flex-1" style={{ flexBasis: 420 }}>
            <p className="text-base font-semibold text-[var(--cc-slate)]">Cancel all in scope</p>
            <p className="mt-1 max-w-[80ch] text-sm leading-relaxed text-[var(--cc-ink-soft)]">
              End every active and paused protocol and cancel their pending touchpoints. Cannot be undone: patients
              would need to be re-enrolled. You will be asked to type{' '}
              <span className="whitespace-nowrap font-semibold text-[var(--cc-slate)]">{CANCEL_PHRASE}</span> to confirm.
            </p>
          </div>
          <button
            type="button"
            onClick={() => openConfirm('cancel')}
            disabled={active + paused === 0 || busy !== null}
            className="cc-btn shrink-0"
            style={{ borderColor: 'var(--cc-red)', color: 'var(--cc-red)' }}
          >
            <OctagonX size={16} />
            {`Cancel ${(active + paused).toLocaleString()} protocols`}
          </button>
        </div>
      </section>

      {/* Confirmation sheet */}
      {confirming && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(31,43,55,0.45)', backdropFilter: 'blur(3px)' }}
          role="dialog"
          aria-modal="true"
          onClick={closeConfirm}
        >
          <div
            className="cc-scroll relative w-full max-w-lg overflow-y-auto bg-white p-6"
            style={{ borderRadius: 20, boxShadow: 'var(--cc-shadow-lg)', maxHeight: '85vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={closeConfirm}
              aria-label="Close"
              className="absolute right-4 top-4 rounded-lg p-2 text-[var(--cc-ink-soft)] transition-colors hover:bg-[var(--cc-sky-bg)]"
            >
              <X size={18} />
            </button>
            {confirming === 'pause' && (
              <>
                <h4 className="cc-display pr-10 text-lg font-semibold text-[var(--cc-slate)]">Pause {active.toLocaleString()} active protocol{active === 1 ? '' : 's'}?</h4>
                <p className="mt-2 text-sm leading-relaxed text-[var(--cc-ink-soft)]">
                  Scope: <span className="font-semibold text-[var(--cc-slate)]">{orgName}</span>. Heather will stop placing
                  scheduled calls and sending scheduled texts right away, including any call that is about to be
                  retried. Patients can still text or call in. You can resume at any time.
                </p>
                <label className="mt-4 block text-[13px] font-medium text-[var(--cc-ink-soft)]">
                  Reason (optional, shown in the audit line)
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="e.g. Twilio incident, holiday freeze"
                    className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                  />
                </label>
                <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
                  <button type="button" onClick={closeConfirm} disabled={busy !== null} className="cc-btn">
                    Keep running
                  </button>
                  <button
                    type="button"
                    onClick={() => void runPause()}
                    disabled={busy !== null}
                    className="cc-btn cc-btn--primary"
                  >
                    {busy === 'pause' ? 'Pausing…' : 'Pause all'}
                  </button>
                </div>
              </>
            )}

            {confirming === 'resume' && (
              <>
                <h4 className="cc-display pr-10 text-lg font-semibold text-[var(--cc-slate)]">Resume protocols?</h4>
                <p className="mt-2 text-sm leading-relaxed text-[var(--cc-ink-soft)]">
                  Scope: <span className="font-semibold text-[var(--cc-slate)]">{orgName}</span>. Scheduled calls and texts
                  start again on their normal schedule. Touchpoints that came due while paused are not back-filled
                  (only ones due in the last 15 minutes fire), so resuming does not trigger a burst of catch-up calls.
                </p>
                <div className="mt-4 space-y-2 text-sm">
                  <label className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="resume-scope"
                      checked={resumeScope === 'bulk'}
                      onChange={() => setResumeScope('bulk')}
                      className="mt-1"
                    />
                    <span>
                      <span className="font-semibold text-[var(--cc-slate)]">Only protocols paused by the bulk pause</span>{' '}
                      <span className="text-[var(--cc-ink-soft)]">({bulkPaused.toLocaleString()})</span>
                      <span className="block text-[13px] text-[var(--cc-ink-soft)]">Protocols a clinician paused individually stay paused.</span>
                    </span>
                  </label>
                  <label className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="resume-scope"
                      checked={resumeScope === 'all'}
                      onChange={() => setResumeScope('all')}
                      className="mt-1"
                    />
                    <span>
                      <span className="font-semibold text-[var(--cc-slate)]">Every paused protocol</span>{' '}
                      <span className="text-[var(--cc-ink-soft)]">({paused.toLocaleString()})</span>
                      <span className="block text-[13px] text-[var(--cc-ink-soft)]">Includes ones paused one-by-one from a patient's page.</span>
                    </span>
                  </label>
                </div>
                <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
                  <button type="button" onClick={closeConfirm} disabled={busy !== null} className="cc-btn">
                    Stay paused
                  </button>
                  <button
                    type="button"
                    onClick={() => void runResume()}
                    disabled={busy !== null || resumeCount === 0}
                    className="cc-btn cc-btn--primary"
                  >
                    {busy === 'resume' ? 'Resuming…' : `Resume ${resumeCount.toLocaleString()}`}
                  </button>
                </div>
              </>
            )}

            {confirming === 'cancel' && (
              <>
                <h4 className="cc-display pr-10 text-lg font-semibold text-[#D2553F]">
                  Cancel {(active + paused).toLocaleString()} protocol{active + paused === 1 ? '' : 's'}?
                </h4>
                <p className="mt-2 text-sm leading-relaxed text-[var(--cc-ink-soft)]">
                  Scope: <span className="font-semibold text-[var(--cc-slate)]">{orgName}</span>. This ends every active and
                  paused protocol, cancels {pending.toLocaleString()} queued touchpoint{pending === 1 ? '' : 's'}, and
                  clears the triage status of patients left with no protocol. It cannot be undone: patients would
                  have to be re-enrolled. If you only need a temporary stop, use Pause instead.
                </p>
                <label className="mt-4 block text-[13px] font-medium text-[var(--cc-ink-soft)]">
                  Reason (optional, stored on each protocol)
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="e.g. Pilot ended"
                    className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                  />
                </label>
                <label
                  className="mt-4 block rounded-xl p-4 text-[13px] font-medium text-[#8c3829]"
                  style={{ border: '1.5px dashed #e39a89', background: 'rgba(251,231,224,0.55)' }}
                >
                  Type <span className="cc-mono whitespace-nowrap font-bold tracking-wide text-[var(--cc-slate)]">{CANCEL_PHRASE}</span> to confirm
                  <input
                    value={cancelPhrase}
                    onChange={(e) => setCancelPhrase(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    className="cc-mono mt-2 w-full rounded-xl border border-[#e39a89] bg-white px-3 py-2.5 text-sm font-semibold tracking-wide text-[var(--cc-ink)]"
                  />
                </label>
                <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
                  <button type="button" onClick={closeConfirm} disabled={busy !== null} className="cc-btn">
                    Go back
                  </button>
                  <button
                    type="button"
                    onClick={() => void runCancel()}
                    disabled={busy !== null || cancelPhrase !== CANCEL_PHRASE}
                    className="cc-btn cc-btn--danger"
                  >
                    {busy === 'cancel' ? 'Cancelling…' : 'Cancel all protocols'}
                  </button>
                </div>
              </>
            )}

            {confirming === 'cancel_selected' && (
              <>
                <h4 className="cc-display pr-10 text-lg font-semibold text-[#D2553F]">
                  Cancel {selected.size.toLocaleString()} selected protocol{selected.size === 1 ? '' : 's'}?
                </h4>
                <p className="mt-2 text-sm leading-relaxed text-[var(--cc-ink-soft)]">
                  This ends the selected protocols and cancels their pending calls and texts. It cannot be undone: the
                  patient would have to be re-enrolled. To stop temporarily, use "Stop selected" instead.
                </p>
                <ul className="cc-scroll mt-3 max-h-40 overflow-y-auto rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] px-3 py-2 text-[13px] text-[var(--cc-ink)]">
                  {selectedRows.map((r) => (
                    <li key={r.protocolId} className="py-0.5">
                      {patientName(r)} · {r.templateName}
                    </li>
                  ))}
                </ul>
                <label className="mt-4 block text-[13px] font-medium text-[var(--cc-ink-soft)]">
                  Reason (optional, stored on each protocol)
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                  />
                </label>
                <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
                  <button type="button" onClick={closeConfirm} disabled={selBusy !== null} className="cc-btn">
                    Go back
                  </button>
                  <button
                    type="button"
                    onClick={() => void runSelected('cancel')}
                    disabled={selBusy !== null}
                    className="cc-btn cc-btn--danger"
                  >
                    {selBusy === 'cancel' ? 'Cancelling…' : `Cancel ${selected.size} protocol${selected.size === 1 ? '' : 's'}`}
                  </button>
                </div>
              </>
            )}

            {confirming === 'stop_outreach_selected' && (
              <>
                <h4 className="cc-display pr-10 text-lg font-semibold text-[#D2553F]">
                  Stop all outreach for {selectedPatients.length.toLocaleString()} patient
                  {selectedPatients.length === 1 ? '' : 's'}?
                </h4>
                <p className="mt-2 text-sm leading-relaxed text-[var(--cc-ink-soft)]">
                  Every active and paused protocol of the selected patients is cancelled with its scheduled calls
                  and texts. Until an admin allows outreach again, Heather will not call or text them, a caregiver of
                  theirs or a clinic on their behalf, and nothing new can be scheduled for them, including callbacks
                  and appointment reminders. If they text or call in, Heather still answers. Cancelled protocols do
                  not come back when outreach is allowed again.
                </p>
                <ul className="cc-scroll mt-3 max-h-40 overflow-y-auto rounded-xl border border-[var(--cc-line)] bg-[#f8fafc] px-3 py-2 text-[13px] text-[var(--cc-ink)]">
                  {selectedPatients.map((r) => (
                    <li key={r.patientId} className="py-0.5">
                      {patientName(r)}
                    </li>
                  ))}
                </ul>
                <label className="mt-4 block text-[13px] font-medium text-[var(--cc-ink-soft)]">
                  Reason (optional, shown on each patient)
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={500}
                    placeholder="For example: asked us by phone not to call"
                    className="mt-1.5 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm font-normal text-[var(--cc-ink)]"
                  />
                </label>
                <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
                  <button type="button" onClick={closeConfirm} disabled={selBusy !== null} className="cc-btn">
                    Go back
                  </button>
                  <button
                    type="button"
                    onClick={() => void runStopOutreachSelected()}
                    disabled={selBusy !== null}
                    className="cc-btn cc-btn--danger"
                  >
                    {selBusy === 'stop_outreach'
                      ? 'Stopping…'
                      : `Stop outreach for ${selectedPatients.length} patient${selectedPatients.length === 1 ? '' : 's'}`}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ActionCard({
  icon,
  accent,
  tint,
  title,
  body,
  buttonLabel,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  accent: string;
  tint: string;
  title: string;
  body: string;
  buttonLabel: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <div className="cc-card flex flex-col p-5">
      <div className="flex items-center gap-3">
        <span
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
          style={{ background: tint, color: accent }}
        >
          {icon}
        </span>
        <p className="text-base font-semibold text-[var(--cc-slate)]">{title}</p>
      </div>
      <p className="mt-3 flex-1 text-sm leading-relaxed text-[var(--cc-ink-soft)]">{body}</p>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        className="cc-btn mt-4 self-start"
      >
        {buttonLabel}
      </button>
    </div>
  );
}
