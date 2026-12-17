/**
 * Patient profile — "Discharge plan" (close the loop, FEATURE_CARE_LOOPS).
 * Self-hiding: renders nothing when the flag is off (the endpoint 404s) or the
 * patient has no care loops.
 *
 * Three groups: Needs you (one-tap Approve / Decline on a proposal; handoffs
 * with the attempt log and "Mark done with note" / "Waive with note"),
 * In progress (what Heather is doing and when she checks next, in the patient's
 * local time), Done (an evidence pill; "Test mode" / "Mock payer" when the
 * evidence came from a test source). Status is a pill, never a colored stroke.
 */
import { useCallback, useEffect, useState } from 'react';
import { ClipboardList } from 'lucide-react';
import {
  approveCareLoopProposal,
  declineCareLoopProposal,
  getPatientDischargePlan,
  updateCareLoop,
  type DischargePlanLoop,
} from '../../api/care-loops';
import {
  evidenceTone,
  formatPatientTime,
  GROUP_LABEL,
  GROUP_TONE,
  groupLoops,
  HANDOFF_REASON_LABEL,
  KIND_LABEL,
  needsYouCount,
  TEST_SOURCE_TONE,
} from '../../lib/command-center/dischargePlan';
import { ActionButton, CardHeader } from './primitives';

function Pill({ label, color, bg }: { label: string; color: string; bg: string }) {
  return (
    <span className="shrink-0 rounded-full font-semibold" style={{ color, background: bg, fontSize: 12, padding: '3px 10px', whiteSpace: 'nowrap' }}>
      {label}
    </span>
  );
}

function LoopRow({ loop, timeZone, onChanged }: { loop: DischargePlanLoop; timeZone: string; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [noteFor, setNoteFor] = useState<'close' | 'waive' | null>(null);
  const [note, setNote] = useState('');
  const [showLog, setShowLog] = useState(loop.group === 'needs_you');

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setNoteFor(null);
      setNote('');
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  const awaitingTap = loop.proposal?.state === 'awaiting_approval';
  return (
    <div className="rounded-xl p-3" style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line)' }}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1" style={{ fontSize: 15, fontWeight: 600, color: 'var(--cc-ink)' }}>
          {loop.title}
        </span>
        <span style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>{KIND_LABEL[loop.kind] ?? loop.kind}</span>
        {loop.evidence && <Pill label={loop.evidence.pill} {...evidenceTone(loop.evidence.pill)} />}
        {loop.evidence?.testMode && <Pill label="Test mode" {...TEST_SOURCE_TONE} />}
        {loop.evidence?.mockPayer && <Pill label="Mock payer" {...TEST_SOURCE_TONE} />}
        {loop.status === 'closed_reported' && <Pill label="Patient said" {...evidenceTone('Patient said')} />}
        {loop.status === 'waived' && <Pill label="Waived" color="var(--cc-ink-soft)" bg="var(--cc-light-gray)" />}
      </div>

      {loop.group === 'in_progress' && (
        <p className="mt-1" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
          {loop.attemptLog.length ? loop.attemptLog[loop.attemptLog.length - 1].text : 'Heather is on it'} · next check {formatPatientTime(loop.nextCheckAt, timeZone)}
          {loop.openAsk && ' · waiting on the patient'}
        </p>
      )}
      {loop.group === 'done' && (
        <p className="mt-1" style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
          Closed {formatPatientTime(loop.closedAt, timeZone)}
        </p>
      )}

      {loop.handoff && loop.status === 'handed_off' && (
        <div className="mt-2" style={{ fontSize: 13, color: 'var(--cc-ink)' }}>
          <strong>{HANDOFF_REASON_LABEL[loop.handoff.reason ?? ''] ?? 'Needs a person'}</strong>
          {loop.handoff.proposedAction && <span style={{ color: 'var(--cc-ink-soft)' }}> · {loop.handoff.proposedAction}</span>}
        </div>
      )}
      {awaitingTap && (
        <div className="mt-2" style={{ fontSize: 13, color: 'var(--cc-ink)' }}>
          {loop.proposal!.summary}
        </div>
      )}

      {loop.attemptLog.length > 0 && (
        <div className="mt-2">
          <button type="button" className="text-sm font-semibold" style={{ color: 'var(--cc-sky-deep)' }} onClick={() => setShowLog((v) => !v)}>
            {showLog ? 'Hide what Heather tried' : `What Heather tried (${loop.attemptLog.length})`}
          </button>
          {showLog && (
            <ul className="mt-1 flex flex-col gap-0.5" style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>
              {loop.attemptLog.map((a, i) => (
                <li key={`${a.at}-${i}`}>
                  {formatPatientTime(a.at, timeZone)} · {a.text}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {error && (
        <p className="mt-2" role="alert" style={{ fontSize: 13, color: 'var(--cc-red)' }}>
          {error}
        </p>
      )}

      {loop.group === 'needs_you' &&
        (noteFor ? (
          <form
            className="mt-3 flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (note.trim()) void run(() => updateCareLoop(loop.id, noteFor, note.trim()));
            }}
          >
            <input
              autoFocus
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={noteFor === 'close' ? 'How you confirmed it (e.g. called the pharmacy)' : 'Why this is not needed'}
              className="min-w-0 flex-1 rounded-xl px-3 py-2 text-sm"
              style={{ border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)', color: 'var(--cc-ink)' }}
              maxLength={500}
            />
            <ActionButton variant="primary" disabled={busy || !note.trim()} onClick={() => void run(() => updateCareLoop(loop.id, noteFor, note.trim()))}>
              {noteFor === 'close' ? 'Mark done' : 'Waive'}
            </ActionButton>
            <ActionButton onClick={() => setNoteFor(null)}>Cancel</ActionButton>
          </form>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {awaitingTap && (
              <>
                <ActionButton variant="primary" disabled={busy} onClick={() => void run(() => approveCareLoopProposal(loop.proposal!.actionId))}>
                  Approve
                </ActionButton>
                <ActionButton disabled={busy} onClick={() => void run(() => declineCareLoopProposal(loop.proposal!.actionId))}>
                  Decline
                </ActionButton>
              </>
            )}
            {loop.status === 'handed_off' && (
              <ActionButton disabled={busy} onClick={() => void run(() => updateCareLoop(loop.id, 'hand_back'))}>
                Hand back to Heather
              </ActionButton>
            )}
            <ActionButton disabled={busy} onClick={() => setNoteFor('close')}>
              Mark done with note
            </ActionButton>
            <ActionButton disabled={busy} onClick={() => setNoteFor('waive')}>
              Waive with note
            </ActionButton>
          </div>
        ))}
    </div>
  );
}

export default function DischargePlanCard({ patientId }: { patientId: string }) {
  const [loops, setLoops] = useState<DischargePlanLoop[]>([]);
  const [timeZone, setTimeZone] = useState('America/New_York');

  const load = useCallback(() => {
    getPatientDischargePlan(patientId)
      .then((res) => {
        setLoops(res.loops);
        setTimeZone(res.timeZone);
      })
      .catch(() => setLoops([]));
  }, [patientId]);

  useEffect(() => {
    load();
  }, [load]);

  if (loops.length === 0) return null;
  const needsYou = needsYouCount(loops);

  return (
    <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
      <CardHeader
        icon={<ClipboardList size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />}
        title="Discharge plan"
        count={needsYou > 0 ? `${needsYou} need you` : `${loops.length} items`}
      />
      <div className="mt-4 flex flex-col gap-4">
        {groupLoops(loops).map(({ group, loops: groupLoopsList }) => (
          <section key={group}>
            <div className="mb-2 flex items-center gap-2">
              <Pill label={GROUP_LABEL[group]} {...GROUP_TONE[group]} />
              <span style={{ fontSize: 12, color: 'var(--cc-ink-soft)' }}>{groupLoopsList.length}</span>
            </div>
            <div className="flex flex-col gap-2">
              {groupLoopsList.map((loop) => (
                <LoopRow key={loop.id} loop={loop} timeZone={timeZone} onChanged={load} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
