/**
 * ED episode — patient-profile panel (FEATURE_ED_EPISODE_TRACKING).
 *
 * The advisory 7-day plan (next contact day/channel/purpose, why, condition
 * triggers), teach-back topics with pre/final scores and a clinician-score
 * override per attempt (kept NEXT TO the model score, never over it), and the
 * follow-up tracker with status pills.
 *
 * Self-hiding: renders only when GET /api/ed-episodes/patients/:id answers 200
 * (flag off, not an ED patient, out of scope or not ED department → nothing).
 * Brand rules: warm status pills, no colored left strokes, "Not recorded" for
 * missing values — never a fabricated clinical value.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { CalendarClock, ClipboardList, GraduationCap, ListChecks } from 'lucide-react';
import {
  fetchPatientEpisode,
  setClinicianScore,
  type PatientEpisode,
  type TeachBackAttemptView,
  type TeachBackTopicView,
  type TopicScore,
} from '../../api/ed-episodes';
import { CardHeader } from './primitives';

/** Warm brand accents — never saturated traffic-light colors. */
export const HIGH = { bg: '#FBE7E0', fg: '#D2553F' };
export const WATCH = { bg: '#F8EADB', fg: '#B57A43' };
export const STABLE = { bg: '#E5F0EA', fg: '#4E8C73' };
export const NEUTRAL = { bg: '#EAF2FA', fg: '#4E7BA6' };
export const NOT_RECORDED = 'Not recorded';
const SOFT = 'var(--cc-ink-soft, #7A7370)';
const LINE = 'var(--cc-line, #E6E1DC)';

export function Pill({ label, tone }: { label: string; tone: { bg: string; fg: string } }) {
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 9px',
        borderRadius: 999,
        background: tone.bg,
        color: tone.fg,
        fontSize: 11,
        fontWeight: 600,
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </span>
  );
}

export function scoreTone(score: number | null | undefined) {
  if (score === 3) return STABLE;
  if (score === 2) return WATCH;
  if (score === 0 || score === 1) return HIGH;
  return NEUTRAL;
}

export function ScorePill({ score, prefix }: { score: number | null | undefined; prefix?: string }) {
  const value = score === null || score === undefined ? NOT_RECORDED : `${score}/3`;
  return <Pill label={prefix ? `${prefix} ${value}` : value} tone={scoreTone(score)} />;
}

const FOLLOWUP_STATUS: Record<string, { label: string; tone: { bg: string; fg: string } }> = {
  unbooked: { label: 'Not booked', tone: WATCH },
  booked: { label: 'Booked', tone: NEUTRAL },
  attended: { label: 'Attended', tone: STABLE },
  missed: { label: 'Missed', tone: HIGH },
  waived: { label: 'Waived', tone: NEUTRAL },
  cancelled: { label: 'Cancelled', tone: NEUTRAL },
};

export function FollowUpStatusPill({ status }: { status: string }) {
  const s = FOLLOWUP_STATUS[status] ?? { label: status, tone: NEUTRAL };
  return <Pill {...s} />;
}

const TYPE_LABEL: Record<string, string> = {
  pcp: 'Primary care',
  specialist: 'Specialist',
  ed_recheck: 'ED recheck',
  imaging: 'Imaging',
  lab: 'Lab',
  wound_check: 'Wound check',
  virtual_urgent_care: 'Virtual urgent care',
  ed_sports_med: 'ED sports medicine',
  other: 'Other',
};

export function followUpLabel(type: string, specialty?: string | null): string {
  const base = TYPE_LABEL[type] ?? type;
  return specialty ? `${base} · ${specialty}` : base;
}

export function formatDay(iso: string | null | undefined): string {
  if (!iso) return NOT_RECORDED;
  // A bare date (due_by) is a calendar day, not UTC midnight.
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T12:00:00` : iso);
  return Number.isNaN(d.getTime())
    ? NOT_RECORDED
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

const STAGE_LABEL: Record<TeachBackAttemptView['stage'], string> = {
  baseline: 'Before teaching',
  reassessment: 'After re-teach',
  retention: 'Retention check',
};

function SubHeading({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <h4
      style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '18px 0 8px', fontSize: 13.5, fontWeight: 600, color: 'var(--cc-ink)' }}
    >
      {icon}
      {children}
    </h4>
  );
}

function AttemptRow({ attempt, onSaved }: { attempt: TeachBackAttemptView; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [score, setScore] = useState<TopicScore>(attempt.clinicianScore ?? attempt.score ?? 3);
  const [note, setNote] = useState(attempt.clinicianNote ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await setClinicianScore(attempt.id, { score, ...(note.trim() ? { note: note.trim() } : {}) });
      setEditing(false);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <li style={{ listStyle: 'none', padding: '8px 0', borderTop: `1px solid ${LINE}` }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: SOFT, minWidth: 110 }}>{STAGE_LABEL[attempt.stage] ?? attempt.stage}</span>
        <ScorePill score={attempt.score} prefix="Model" />
        {attempt.clinicianScore !== null && <ScorePill score={attempt.clinicianScore} prefix="Clinician" />}
        <span style={{ fontSize: 11.5, color: SOFT }}>{formatDay(attempt.createdAt)}</span>
        {!editing && (
          <button type="button" className="cc-btn" style={{ marginLeft: 'auto', fontSize: 12 }} onClick={() => setEditing(true)}>
            {attempt.clinicianScore !== null ? 'Change clinician score' : 'Score as clinician'}
          </button>
        )}
      </div>
      <p style={{ margin: '4px 0 0', fontSize: 13, lineHeight: 1.5, color: attempt.patientWords ? 'var(--cc-ink)' : SOFT }}>
        {attempt.patientWords ? <>&ldquo;{attempt.patientWords}&rdquo;</> : NOT_RECORDED}
      </p>
      {attempt.clinicianNote && !editing && (
        <p style={{ margin: '4px 0 0', fontSize: 12, color: SOFT }}>
          Clinician note: {attempt.clinicianNote}
          {attempt.clinicianScoredBy ? `, ${attempt.clinicianScoredBy}` : ''}
        </p>
      )}
      {editing && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 8 }}>
          <label style={{ fontSize: 12, color: SOFT }} htmlFor={`score-${attempt.id}`}>
            Clinician score
          </label>
          <select
            id={`score-${attempt.id}`}
            value={score}
            onChange={(e) => setScore(Number(e.target.value) as TopicScore)}
            style={{ borderRadius: 10, border: `1px solid ${LINE}`, padding: '4px 8px', fontSize: 13, fontFamily: 'inherit', background: '#fff' }}
          >
            <option value={0}>0: missing</option>
            <option value={1}>1: wrong or unsafe</option>
            <option value={2}>2: partial</option>
            <option value={3}>3: correct, own words</option>
          </select>
          <input
            aria-label="Clinician note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={2000}
            placeholder="Note (optional)"
            style={{ flex: '1 1 180px', minWidth: 0, borderRadius: 10, border: `1px solid ${LINE}`, padding: '5px 8px', fontSize: 13, fontFamily: 'inherit' }}
          />
          <button type="button" className="cc-btn cc-btn--primary" disabled={saving} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="cc-btn" disabled={saving} onClick={() => setEditing(false)}>
            Cancel
          </button>
          <span style={{ flexBasis: '100%', fontSize: 11.5, color: SOFT }}>The model score is kept; yours sits beside it.</span>
          {error && (
            <span role="alert" style={{ flexBasis: '100%', fontSize: 12, color: HIGH.fg }}>
              {error}
            </span>
          )}
        </div>
      )}
    </li>
  );
}

function TopicBlock({ topic, onSaved }: { topic: TeachBackTopicView; onSaved: () => void }) {
  return (
    <div style={{ padding: '10px 0', borderTop: `1px solid ${LINE}` }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
        <span style={{ flex: '1 1 220px', minWidth: 0, fontSize: 13.5, fontWeight: 600, color: 'var(--cc-ink)' }}>{topic.label}</span>
        <ScorePill score={topic.preScore} prefix="Pre" />
        <ScorePill score={topic.finalScore} prefix="Final" />
        {topic.isGap && <Pill label="Gap" tone={WATCH} />}
      </div>
      {topic.attempts.length === 0 ? (
        <p style={{ margin: '4px 0 0', fontSize: 12.5, color: SOFT }}>Not yet asked.</p>
      ) : (
        <ul style={{ margin: '6px 0 0', padding: 0 }}>
          {topic.attempts.map((a) => (
            <AttemptRow key={a.id} attempt={a} onSaved={onSaved} />
          ))}
        </ul>
      )}
    </div>
  );
}

export function EdEpisodePanel({
  patientId,
  wrapper,
}: {
  patientId: string;
  /** Wraps the panel only when there is something to show. */
  wrapper?: (panel: ReactNode) => ReactNode;
}) {
  const [data, setData] = useState<PatientEpisode | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchPatientEpisode(patientId));
    } catch {
      // 404 (flag off / not ED / out of scope) or 403 → stay hidden.
      setData(null);
    }
  }, [patientId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) return null;
  const { plan } = data;

  const panel = (
    <section>
      <CardHeader
        icon={<ClipboardList size={18} style={{ color: 'var(--cc-sky-deep, #4E7BA6)' }} aria-hidden />}
        title="ED episode"
        count={`Day ${data.today} of 7`}
      />

      <SubHeading icon={<CalendarClock size={14} aria-hidden style={{ color: SOFT }} />}>Advisory plan</SubHeading>
      <p style={{ margin: '0 0 6px', fontSize: 11.5, color: SOFT }}>Computed and shown only; it does not schedule anything.</p>
      {plan.next ? (
        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5, color: 'var(--cc-ink)' }}>
          Next: <strong>Day {plan.next.day}</strong> by {plan.next.channel === 'sms' ? 'text' : 'call'}
          {plan.next.timeHint ? ` (${plan.next.timeHint})` : ''} : {plan.next.purpose}
        </p>
      ) : plan.close ? (
        <p style={{ margin: 0, fontSize: 13.5, color: 'var(--cc-ink)' }}>
          Ready to close ({plan.close.reason === 'resolved' ? 'symptoms resolved' : '7-day window complete'}), pending human review.
        </p>
      ) : (
        <p style={{ margin: 0, fontSize: 13.5, color: SOFT }}>No next contact planned.</p>
      )}
      {plan.closeBlockedBy.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
          {plan.closeBlockedBy.map((b) => (
            <Pill key={b} label={`Close blocked: ${b}`} tone={HIGH} />
          ))}
        </div>
      )}
      {plan.basis.length > 0 && (
        <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12.5, lineHeight: 1.55, color: SOFT }}>
          {plan.basis.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
      )}
      {plan.triggers.length > 0 && (
        <>
          <p style={{ margin: '10px 0 4px', fontSize: 12, fontWeight: 600, color: SOFT }}>Condition triggers</p>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.55, color: 'var(--cc-ink)' }}>
            {plan.triggers.map((t, i) => (
              <li key={`${t.kind}-${i}`}>
                {t.day !== undefined ? `Day ${t.day}: ` : ''}
                {t.prompt}
                {t.optIn ? ' (opt-in)' : ''}
              </li>
            ))}
          </ul>
        </>
      )}

      <SubHeading icon={<GraduationCap size={14} aria-hidden style={{ color: SOFT }} />}>
        Teach-back{data.teachBack.gaps.length ? ` · ${data.teachBack.gaps.length} gap${data.teachBack.gaps.length === 1 ? '' : 's'}` : ''}
      </SubHeading>
      {data.teachBack.topics.every((t) => t.attempts.length === 0) ? (
        <p style={{ margin: 0, fontSize: 13, color: SOFT }}>{NOT_RECORDED}</p>
      ) : (
        data.teachBack.topics.map((t) => <TopicBlock key={t.topic} topic={t} onSaved={load} />)
      )}

      <SubHeading icon={<ListChecks size={14} aria-hidden style={{ color: SOFT }} />}>Follow-ups</SubHeading>
      {data.followUps.length === 0 ? (
        <p style={{ margin: 0, fontSize: 13, color: SOFT }}>{NOT_RECORDED}</p>
      ) : (
        <ul style={{ margin: 0, padding: 0 }}>
          {data.followUps.map((f) => (
            <li key={f.id} style={{ listStyle: 'none', padding: '8px 0', borderTop: `1px solid ${LINE}` }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                <span style={{ flex: '1 1 200px', minWidth: 0, fontSize: 13.5, color: 'var(--cc-ink)' }}>
                  {followUpLabel(f.requirementType, f.specialty)}
                </span>
                <FollowUpStatusPill status={f.status} />
              </div>
              <div style={{ fontSize: 12, color: SOFT, marginTop: 2 }}>
                Due {formatDay(f.dueBy)} · Where: {f.location || NOT_RECORDED} · Phone: {f.phone || NOT_RECORDED} · Last checked{' '}
                {formatDay(f.lastCheckedAt)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  return <>{wrapper ? wrapper(panel) : panel}</>;
}

export default EdEpisodePanel;
