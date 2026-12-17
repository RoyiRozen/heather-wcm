/**
 * Care Team Command Center — Alert / Follow-up Action screen.
 *
 * Surfaces a single escalation as: what happened (AI summary + context) and a
 * recommended action, with the recommended action triggerable directly
 * (call with Heather, send a message, mark reviewed / resolved).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowLeft,
  Phone,
  MessageSquare,
  Sparkles,
  Siren,
  CheckCircle2,
  Send,
  X,
  Quote,
  Stethoscope,
  MapPinned,
  SearchX,
  ShieldCheck,
  ChevronRight,
} from 'lucide-react';
import {
  api,
  initiateCall,
  sendMessageToPatient,
  CARE_SETTING_TYPE_LABELS,
  DISPOSITION_OUTCOME_LABELS,
  type CareSettingType,
  type DispositionOutcome,
  type Escalation,
  type EscalationVerificationState,
} from '../../api';
import { shouldThrottleCall, clearCallThrottle } from '../../lib/callGuard';
import '../../lib/command-center/tokens.css';
import { patientName } from '../../lib/command-center/riskScoring';
import { alertSourceLabel, decisionBasisLines, patientDestinationLabel } from '../../lib/command-center/alertProvenance';
import CallIdChip from '../CallIdChip';
import { useTelephony } from '../../lib/telephony';
import { ActionButton, AfterHoursTag, PageFailureBanner, PageShell, PageSkippedNote, SlaCountdownPill, Spinner, tierColor } from './primitives';

function navigate(path: string) {
  window.history.pushState({}, '', path);
}

const LEVEL_META: Record<Escalation['level'], { label: string; tier: 'red' | 'amber' | 'green' }> = {
  emergency: { label: 'Emergency', tier: 'red' },
  urgent: { label: 'Urgent', tier: 'amber' },
  moderate: { label: 'Moderate', tier: 'green' },
};

function defaultRecommendation(e: Escalation): string {
  if (e.recommendation) return e.recommendation;
  if (e.level === 'emergency')
    return 'Call the patient now with Heather to assess symptoms; escalate to the on-call provider if unstable.';
  if (e.level === 'urgent')
    return 'Reach out today: place a Heather call or send a check-in message to clarify symptoms before they worsen.';
  return 'Review the context and send a reassurance / check-in message; schedule a follow-up if needed.';
}

export default function AlertActionScreen({ escalationId }: { escalationId: string }) {
  const [esc, setEsc] = useState<Escalation | null>(null);
  const [loading, setLoading] = useState(true);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  // Phone off for this site (TELEPHONY=off, WCM Phase I): no calling or texting from here.
  const telephony = useTelephony();
  const [toast, setToast] = useState<string | null>(null);
  const [resolvedStatus, setResolvedStatus] = useState<Escalation['status'] | null>(null);
  const [warranted, setWarranted] = useState<boolean | null>(null);
  const [careTeamNote, setCareTeamNote] = useState<string | null>(null);
  const [actualDisposition, setActualDisposition] = useState<CareSettingType | null>(null);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [verificationState, setVerificationState] = useState<EscalationVerificationState>('none');
  const [dispositionOutcome, setDispositionOutcome] = useState<DispositionOutcome>('pending');

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      // Detail endpoint carries extras the list omits (e.g. the originating
      // call SID for voice alerts); fall back to the list if it fails.
      .getEscalation(escalationId)
      .catch(() =>
        api.getEscalations().then((list) => list.find((e) => e.id === escalationId) ?? null)
      )
      .then((found) => {
        if (!active) return;
        setEsc(found ?? null);
        if (found) {
          setResolvedStatus(found.status);
          setWarranted(found.clinicallyWarranted ?? null);
          setActualDisposition(found.actualDisposition ?? null);
          setVerificationState(found.verificationState ?? 'none');
          setDispositionOutcome(found.dispositionOutcome ?? 'pending');
          // Best-effort: surface Heather's latest post-call care-team note.
          api
            .getPatientStatusSummary(found.patientId)
            .then((summary) => {
              if (!active) return;
              setCareTeamNote(summary.summaryRun?.careTeamRecommendation ?? null);
            })
            .catch(() => undefined);
        }
      })
      .catch((err) => console.error('Alert load failed', err))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [escalationId]);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3200);
  };

  const handleCall = useCallback(async () => {
    if (!esc || busy) return;
    setBusy(true);
    try {
      if (shouldThrottleCall(esc.patientId)) {
        flash('A call was recently placed for this patient.');
        setBusy(false);
        return;
      }

      await initiateCall(esc.patientId, 'Care Team', `Follow-up on alert: ${esc.reason}`);
      flash('Heather is placing the call…');
    } catch {
      clearCallThrottle(esc.patientId);
      flash('Could not place the call.');
    } finally {
      setBusy(false);
    }
  }, [esc, busy]);

  const handleSend = useCallback(async () => {
    if (!esc || !draft.trim() || busy) return;
    setBusy(true);
    try {
      await sendMessageToPatient(esc.patientId, draft.trim(), 'Care Team');
      flash('Message sent.');
      setDraft('');
      setComposerOpen(false);
    } catch {
      flash('Could not send the message.');
    } finally {
      setBusy(false);
    }
  }, [esc, draft, busy]);

  const setStatus = useCallback(
    async (status: 'reviewed' | 'resolved') => {
      if (!esc || busy) return;
      setBusy(true);
      try {
        if (status === 'reviewed') await api.markEscalationReviewed(esc.id);
        else await api.updateEscalationStatus(esc.id, 'resolved');
        setResolvedStatus(status);
        flash(status === 'reviewed' ? 'Marked as reviewed.' : 'Alert resolved.');
      } catch {
        flash('Could not update the alert.');
      } finally {
        setBusy(false);
      }
    },
    [esc, busy],
  );

  const labelPrecision = useCallback(
    async (value: boolean) => {
      if (!esc || busy) return;
      setBusy(true);
      try {
        await api.labelEscalationPrecision(esc.id, value);
        setWarranted(value);
        flash(value ? 'Marked clinically warranted.' : 'Marked false positive.');
      } catch {
        flash('Could not save the label.');
      } finally {
        setBusy(false);
      }
    },
    [esc, busy],
  );

  const confirmDisposition = useCallback(
    async (disposition: CareSettingType, careSettingId?: string | null) => {
      if (!esc || busy) return;
      setBusy(true);
      try {
        const result = await api.confirmEscalationDisposition(esc.id, {
          actualDisposition: disposition,
          careSettingId: careSettingId ?? null,
        });
        setActualDisposition(disposition);
        setVerificationState(result.verification?.state ?? 'none');
        setOverrideOpen(false);
        flash(
          result.verification?.armed
            ? 'Destination confirmed. Heather will verify it happened.'
            : 'Destination confirmed.'
        );
      } catch {
        flash('Could not save the destination.');
      } finally {
        setBusy(false);
      }
    },
    [esc, busy],
  );

  const recordOutcome = useCallback(
    async (outcome: Exclude<DispositionOutcome, 'pending'>) => {
      if (!esc || busy) return;
      setBusy(true);
      try {
        const result = await api.verifyEscalationOutcome(esc.id, { outcome });
        setDispositionOutcome(outcome);
        setVerificationState(result.verification?.state ?? verificationState);
        flash(
          result.verification?.status === 'exception'
            ? 'Recorded, flagged for the care team.'
            : 'Outcome recorded.'
        );
      } catch {
        flash('Could not record the outcome.');
      } finally {
        setBusy(false);
      }
    },
    [esc, busy, verificationState],
  );

  const meta = useMemo(() => (esc ? LEVEL_META[esc.level] : null), [esc]);

  if (loading) {
    return (
      <div className="cc-root cc-root--fill">
        <PageShell narrow><Spinner /></PageShell>
      </div>
    );
  }

  if (!esc || !meta) {
    return (
      <div className="cc-root cc-root--fill">
        <PageShell narrow>
          <div className="cc-card cc-empty">
            <SearchX size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
            <strong>Alert not found.</strong>
            <button onClick={() => navigate('/clinician-dashboard')} className="cc-btn cc-btn--sm mt-3" style={{ minHeight: 40 }}>
              <ArrowLeft size={15} aria-hidden /> Back to clinician dashboard
            </button>
          </div>
        </PageShell>
      </div>
    );
  }

  const c = tierColor(meta.tier);
  const name = esc.patient ? patientName(esc.patient) : 'Patient';
  const recommendation = defaultRecommendation(esc);

  return (
    <div className="cc-root cc-root--fill">
      <PageShell narrow>
        <button
          onClick={() => navigate('/clinician-dashboard')}
          className="mb-4 inline-flex min-h-[40px] items-center gap-2 rounded-lg text-sm font-semibold transition-colors hover:text-[var(--cc-slate)]"
          style={{ color: 'var(--cc-ink-soft)' }}
        >
          <ArrowLeft size={16} aria-hidden /> Clinician Dashboard
        </button>

        {/* Alert banner — this card is the page header */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
          className="cc-card overflow-hidden"
        >
          <div
            className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4 px-6 py-6 lg:px-8"
            style={{ background: `linear-gradient(120deg, ${c.bg} 0%, rgba(255,255,255,0.6) 70%, #fff 100%)` }}
          >
            <div className="flex min-w-0 items-center gap-4">
              <span
                className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl ${meta.tier === 'red' ? 'cc-pulse' : ''}`}
                style={{ background: c.fg, color: '#fff' }}
              >
                <Siren size={26} aria-hidden />
              </span>
              <div className="min-w-0">
                <span className="cc-mono block text-xs font-bold uppercase tracking-widest" style={{ color: c.fg }}>{meta.label} alert</span>
                <h1 className="cc-display mt-1 break-words" style={{ fontSize: 32, fontWeight: 600, lineHeight: 1.12, letterSpacing: '-0.02em' }}>{name}</h1>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {/* Pilot P0-7/P0-8: study priority + live SLA countdown, after-hours marker */}
              <span className="inline-flex" style={{ zoom: 1.12 }}>
                <SlaCountdownPill level={esc.level} createdAt={esc.createdAt} acknowledgedAt={esc.acknowledgedAt} />
              </span>
              {esc.afterHours && (
                <span className="inline-flex" style={{ zoom: 1.12 }}>
                  <AfterHoursTag />
                </span>
              )}
              {resolvedStatus && resolvedStatus !== 'unreviewed' && (
                <span className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-bold" style={{ background: 'var(--cc-green-bg)', color: '#3d705b' }}>
                  <CheckCircle2 size={15} aria-hidden /> {resolvedStatus === 'resolved' ? 'Resolved' : 'Reviewed'}
                </span>
              )}
            </div>
          </div>

          {/* Pilot P0-7: a failed on-call page must be unmissable — it sits inside
              the header card, directly under the patient's name. */}
          {esc.notificationStatus === 'failed' && (
            <div className="border-t px-6 py-4 lg:px-8" style={{ borderColor: 'var(--cc-line)' }}>
              <PageFailureBanner notificationStatus={esc.notificationStatus} repaged={!!esc.repagedAt} />
            </div>
          )}
          {/* ED pilot program: nobody paged on purpose (after hours, or no ED on-call list). */}
          {esc.notificationStatus === 'skipped' && (
            <div className="border-t px-6 py-4 lg:px-8" style={{ borderColor: 'var(--cc-line)' }}>
              <PageSkippedNote notificationStatus={esc.notificationStatus} skipReason={esc.notificationSkipReason} />
            </div>
          )}
        </motion.div>

        <div className="mt-6 grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
          {/* What happened */}
          <div className="flex min-w-0 flex-col gap-6">
            <Card icon={<Stethoscope size={16} style={{ color: 'var(--cc-sky-deep)' }} />} title="What happened">
              <p style={{ fontSize: 16, lineHeight: 1.6, color: 'var(--cc-ink)' }}>{esc.reason}</p>
              {esc.messageContext && (
                <div className="mt-4 flex gap-3 rounded-xl p-4" style={{ background: '#f7f8fa', border: '1px solid var(--cc-line)' }}>
                  <Quote size={18} className="mt-0.5 shrink-0" style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
                  <p className="min-w-0 italic" style={{ fontSize: 14.5, lineHeight: 1.6, color: 'var(--cc-ink-soft)' }}>
                    "{esc.messageContext}"
                  </p>
                </div>
              )}
              {patientDestinationLabel(esc.patientDestination) && (
                <p className="mt-4" style={{ fontSize: 14.5, lineHeight: 1.6, color: 'var(--cc-ink)' }}>
                  <span style={{ color: 'var(--cc-ink-soft)' }}>Heather told the patient: </span>
                  <span style={{ fontWeight: 600 }}>{patientDestinationLabel(esc.patientDestination)}</span>
                </p>
              )}
              {/* Nov 25, 2026: the triage decision behind the alert, when one answered. */}
              {decisionBasisLines(esc.decisionBasis).length > 0 && (
                <div className="mt-4 rounded-xl px-4 py-3" style={{ background: 'var(--cc-sky-bg)', border: '1px solid #cce3f7' }}>
                  <p className="text-[12px] font-semibold uppercase" style={{ letterSpacing: '0.06em', color: 'var(--cc-sky-deep)' }}>
                    Why Heather decided this
                  </p>
                  <ul className="mt-2 flex flex-col gap-1" style={{ fontSize: 14.5, lineHeight: 1.55, color: 'var(--cc-ink)' }}>
                    {decisionBasisLines(esc.decisionBasis).map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
                <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                  Flagged {new Date(esc.createdAt).toLocaleString()} · {esc.promptType}
                  {alertSourceLabel(esc.raisedBy) ? ` · Raised by: ${alertSourceLabel(esc.raisedBy)}` : ''}
                </span>
                <CallIdChip callSid={esc.callSid} />
              </div>
            </Card>

            {/* Recommended action */}
            <Card icon={<Sparkles size={16} style={{ color: 'var(--cc-lavender-deep)' }} />} title="Recommended action">
              <p style={{ fontSize: 15.5, lineHeight: 1.6, color: 'var(--cc-ink)' }}>{recommendation}</p>
            </Card>

            {/* Disposition routing (FEATURE_DISPOSITION_ROUTING): where within
                the band. Renders only when a recommendation or care map exists
                for this alert — flag off, the API never sends either. */}
            {(esc.recommendedDisposition || (esc.careMap && esc.careMap.length > 0)) && (
              <Card icon={<MapPinned size={16} style={{ color: 'var(--cc-sky-deep)' }} />} title="Where should they be seen?">
                {esc.recommendedDisposition && (
                  <p className="rounded-xl px-4 py-3" style={{ fontSize: 15, lineHeight: 1.6, background: 'var(--cc-sky-bg)', border: '1px solid #cce3f7' }}>
                    <span className="font-semibold" style={{ color: 'var(--cc-slate)' }}>Suggested: {CARE_SETTING_TYPE_LABELS[esc.recommendedDisposition]}</span>
                    {esc.recommendedDispositionRationale && (
                      <span style={{ color: 'var(--cc-ink-soft)' }}>
                        {' · '}{esc.recommendedDispositionRationale.replace(/\s*\[(rule|model):[^\]]+\]\s*$/, '')}
                      </span>
                    )}
                  </p>
                )}
                {actualDisposition ? (
                  <>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <span className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-bold" style={{ background: 'var(--cc-green-bg)', color: '#3d705b' }}>
                      <CheckCircle2 size={15} aria-hidden /> Routed to {CARE_SETTING_TYPE_LABELS[actualDisposition]}
                    </span>
                    {esc.recommendedDisposition && esc.recommendedDisposition !== actualDisposition && (
                      <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: 'var(--cc-amber-bg)', color: '#774f2f' }}>overrode suggestion</span>
                    )}
                    {verificationState !== 'none' && (
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold"
                        style={
                          verificationState === 'exception'
                            ? { background: 'var(--cc-red-bg)', color: 'var(--cc-red)' }
                            : verificationState === 'confirmed'
                              ? { background: 'var(--cc-green-bg)', color: '#3d705b' }
                              : { background: 'var(--cc-lavender-bg)', color: 'var(--cc-lavender-deep)' }
                        }
                      >
                        <ShieldCheck size={13} aria-hidden /> verification: {verificationState.replace(/_/g, ' ')}
                      </span>
                    )}
                    {dispositionOutcome !== 'pending' && (
                      <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: '#f7f8fa', color: 'var(--cc-ink)', border: '1px solid var(--cc-line-strong)' }}>
                        {DISPOSITION_OUTCOME_LABELS[dispositionOutcome]}
                      </span>
                    )}
                  </div>
                  {/* Care-team confirmation of what happened (Wave 5). Heather's
                      callback records this too; whichever lands first closes the loop. */}
                  {dispositionOutcome === 'pending' && verificationState !== 'exception' && (
                    <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
                      <div className="cc-eyebrow">Did it happen?</div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        {(Object.keys(DISPOSITION_OUTCOME_LABELS) as Array<Exclude<DispositionOutcome, 'pending'>>).map((outcome) => (
                          <button
                            key={outcome}
                            type="button"
                            disabled={busy}
                            onClick={() => recordOutcome(outcome)}
                            className="cc-btn cc-btn--sm"
                            style={{
                              minHeight: 40,
                              ...(outcome === 'no_show'
                                ? { background: 'var(--cc-amber-bg)', color: '#774f2f', borderColor: '#e5bf92' }
                                : {}),
                              cursor: busy ? 'wait' : 'pointer',
                            }}
                          >
                            {DISPOSITION_OUTCOME_LABELS[outcome]}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  </>
                ) : (
                  <div className="mt-4 flex flex-col gap-3">
                    <div className="flex flex-wrap gap-2">
                      {esc.recommendedDisposition && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => confirmDisposition(esc.recommendedDisposition as CareSettingType, esc.recommendedCareSettingId ?? null)}
                          className="cc-btn cc-btn--sky flex-1"
                          style={{ minHeight: 42, cursor: busy ? 'wait' : 'pointer' }}
                        >
                          <CheckCircle2 size={16} aria-hidden /> Confirm suggested
                        </button>
                      )}
                      {esc.careMap && esc.careMap.length > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setOverrideOpen((v) => !v)}
                          aria-expanded={overrideOpen}
                          className="cc-btn flex-1"
                          style={{ minHeight: 42, cursor: busy ? 'wait' : 'pointer' }}
                        >
                          {esc.recommendedDisposition ? 'Choose another' : 'Choose destination'}
                        </button>
                      )}
                    </div>
                    {overrideOpen && esc.careMap && (
                      <div className="flex flex-wrap gap-2 rounded-xl p-3" style={{ background: '#f7f8fa', border: '1px solid var(--cc-line)' }}>
                        {esc.careMap.map((entry) => (
                          <button
                            key={entry.id}
                            type="button"
                            disabled={busy}
                            onClick={() => confirmDisposition(entry.settingType, entry.id)}
                            className="cc-btn cc-btn--sm"
                            style={{
                              minHeight: 40,
                              ...(entry.settingType === esc.recommendedDisposition
                                ? { background: 'var(--cc-sky-bg)', borderColor: 'var(--cc-sky)' }
                                : {}),
                            }}
                          >
                            {entry.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </Card>
            )}

            {/* Heather's post-call note to the care team (CC-10, display-only) */}
            {careTeamNote && (
              <Card icon={<MessageSquare size={16} style={{ color: 'var(--cc-sky-deep)' }} />} title="Heather's note to the care team">
                <p style={{ fontSize: 15, lineHeight: 1.6, color: 'var(--cc-ink)' }}>{careTeamNote}</p>
              </Card>
            )}
          </div>

          {/* Act now rail */}
          <div className="min-w-0 lg:sticky lg:top-6 lg:self-start">
            <Card icon={<Phone size={16} style={{ color: 'var(--cc-sky-deep)' }} />} title="Act now">
              <div className="flex flex-col gap-3">
                <ActionButton variant={meta.tier === 'red' ? 'danger' : 'primary'} onClick={handleCall} disabled={busy || telephony.off} full>
                  <Phone size={15} /> Call with Heather
                </ActionButton>
                <ActionButton variant="ghost" onClick={() => setComposerOpen(true)} disabled={busy || telephony.off} full>
                  <MessageSquare size={15} /> Send a message
                </ActionButton>
                {telephony.off && (
                  <p className="text-[12.5px]" style={{ color: 'var(--cc-ink-soft)' }}>
                    {telephony.reason}
                  </p>
                )}
                <div className="mt-2 h-px" style={{ background: 'var(--cc-line)' }} />
                <div className="cc-eyebrow">Close the loop</div>
                <div className="grid grid-cols-2 gap-2">
                  <ActionButton variant="ghost" onClick={() => setStatus('reviewed')} disabled={busy} full>
                    Mark reviewed
                  </ActionButton>
                  <ActionButton variant="ghost" onClick={() => setStatus('resolved')} disabled={busy} full>
                    <CheckCircle2 size={15} /> Resolve alert
                  </ActionButton>
                </div>

                {/* Escalation-precision label — the single RN action that
                    labels our pilot precision metric. */}
                <div className="mt-2 h-px" style={{ background: 'var(--cc-line)' }} />
                <div className="cc-eyebrow">Was this clinically warranted?</div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => labelPrecision(true)}
                    disabled={busy}
                    aria-pressed={warranted === true}
                    className="flex min-h-[42px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-semibold transition-colors hover:border-[var(--cc-sky-deep)]"
                    style={{
                      background: warranted === true ? 'var(--cc-green-bg)' : 'var(--cc-card)',
                      color: warranted === true ? '#3d705b' : 'var(--cc-ink)',
                      border: `1px solid ${warranted === true ? 'var(--cc-green)' : 'var(--cc-line-strong)'}`,
                      cursor: busy ? 'wait' : 'pointer',
                    }}
                  >
                    <CheckCircle2 size={15} aria-hidden /> Warranted
                  </button>
                  <button
                    type="button"
                    onClick={() => labelPrecision(false)}
                    disabled={busy}
                    aria-pressed={warranted === false}
                    className="flex min-h-[42px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-semibold transition-colors hover:border-[var(--cc-sky-deep)]"
                    style={{
                      background: warranted === false ? 'var(--cc-amber-bg)' : 'var(--cc-card)',
                      color: warranted === false ? '#774f2f' : 'var(--cc-ink)',
                      border: `1px solid ${warranted === false ? 'var(--cc-amber)' : 'var(--cc-line-strong)'}`,
                      cursor: busy ? 'wait' : 'pointer',
                    }}
                  >
                    <X size={15} aria-hidden /> False positive
                  </button>
                </div>
              </div>
              <button
                onClick={() => navigate(`/clinician-dashboard/patient/${esc.patientId}`)}
                className="mt-5 flex min-h-[40px] w-full items-center justify-center gap-1 border-t pt-4 text-sm font-semibold transition-colors hover:text-[var(--cc-sky-deeper)]"
                style={{ color: 'var(--cc-sky-deep)', borderColor: 'var(--cc-line)' }}
              >
                Open full patient profile <ChevronRight size={16} aria-hidden />
              </button>
            </Card>
          </div>
        </div>
      </PageShell>

      {/* Composer */}
      {composerOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center p-4 sm:items-center" style={{ background: 'rgba(31,43,55,0.45)', backdropFilter: 'blur(3px)' }} onClick={() => setComposerOpen(false)}>
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={`Message ${name}`}
            className="cc-card w-full max-w-lg p-6"
            style={{ boxShadow: 'var(--cc-shadow-lg)', maxHeight: '85vh', overflowY: 'auto' }}
          >
            <div className="mb-4 flex items-center justify-between gap-3">
              <h3 className="cc-display min-w-0 truncate" style={{ fontSize: 18, fontWeight: 600 }}>Message {name}</h3>
              <button
                onClick={() => setComposerOpen(false)}
                aria-label="Close"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-black/[.05]"
              >
                <X size={18} style={{ color: 'var(--cc-ink-soft)' }} />
              </button>
            </div>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={4}
              autoFocus
              placeholder="Write a short, clear message…"
              aria-label={`Message to ${name}`}
              className="w-full resize-none rounded-xl p-3 text-[15px]"
              style={{ border: '1px solid var(--cc-line-strong)', background: '#fff', lineHeight: 1.55 }}
            />
            <div className="mt-4 flex justify-end gap-2">
              <ActionButton variant="ghost" onClick={() => setComposerOpen(false)}>Cancel</ActionButton>
              <ActionButton variant="primary" onClick={handleSend} disabled={!draft.trim() || busy || telephony.off}>
                <Send size={14} /> Send
              </ActionButton>
            </div>
          </motion.div>
        </div>
      )}

      {toast && (
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          role="status"
          className="cc-card fixed bottom-6 left-1/2 z-50 -translate-x-1/2 px-5 py-3 text-sm font-semibold"
          style={{ boxShadow: 'var(--cc-shadow-lg)' }}
        >
          {toast}
        </motion.div>
      )}
    </div>
  );
}

function Card({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-6"
    >
      <div className="mb-4 flex items-center gap-2.5">
        <span
          aria-hidden
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
          style={{ background: '#f3f5f8' }}
        >
          {icon}
        </span>
        <h2 className="cc-display min-w-0" style={{ fontSize: 17, fontWeight: 600 }}>{title}</h2>
      </div>
      {children}
    </motion.div>
  );
}
