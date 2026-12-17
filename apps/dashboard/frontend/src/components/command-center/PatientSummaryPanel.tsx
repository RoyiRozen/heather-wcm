/**
 * Patient Summary rail (right side of the dashboard).
 * Shows the selected patient's profile snapshot + Heather's AI memory summary.
 * "Open full profile" navigates to the dedicated profile page.
 */
import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Phone,
  MessageSquare,
  ArrowUpRight,
  Stethoscope,
  HeartPulse,
  ShieldCheck,
  PhoneOff,
  PhoneMissed,
  PhoneCall,
} from 'lucide-react';
import { api, initiateCall, type Patient, type CallHistoryEntry } from '../../api';
import { shouldThrottleCall } from '../../lib/callGuard';
import { initials, patientName } from '../../lib/command-center/riskScoring';
import { deriveDemographics } from '../../lib/command-center/patientData';
import {
  deriveContactSummary,
  CONTACT_STATUS_LABEL,
  type ContactSummary,
} from '../../lib/command-center/contactStatus';
import { Avatar, RiskPill, ActionButton, tierColor } from './primitives';
import { useTelephony } from '../../lib/telephony';
import type { QueueRow } from './RiskQueue';

/** Inner tile inside the "Active Patient" card: 12px radius, hairline border,
 *  no shadow of its own — the outer card carries the elevation. */
const TILE = 'rounded-xl border';
const TILE_STYLE = { borderColor: 'var(--cc-line)', background: 'var(--cc-card)' } as const;

function navigate(path: string) {
  window.history.pushState({}, '', path);
}

export default function PatientSummaryPanel({ row }: { row: QueueRow | null }) {
  const [fullPatient, setFullPatient] = useState<Patient | null>(null);
  const [contact, setContact] = useState<ContactSummary | null>(null);
  // Phone off for this site (TELEPHONY=off, WCM Phase I).
  const telephony = useTelephony();

  useEffect(() => {
    if (!row) return;
    let active = true;
    setContact(null);
    Promise.all([
      api.getPatient(row.patient.id).catch(() => null),
      api.getCallHistory(row.patient.id).catch(() => ({ calls: [] as CallHistoryEntry[] })),
    ])
      .then(([details, history]) => {
        if (!active) return;
        setFullPatient(details?.patient ?? null);
        setContact(deriveContactSummary(history?.calls));
      })
      .catch(() => {
        if (!active) return;
        setFullPatient(null);
        setContact(null);
      });
    return () => {
      active = false;
    };
  }, [row]);

  if (!row) {
    return (
      <div className="cc-empty" style={{ minHeight: 240, justifyContent: 'center' }}>
        <Stethoscope size={28} aria-hidden style={{ color: 'var(--cc-ink-soft)' }} />
        <strong>Select a patient</strong>
        <span style={{ maxWidth: '40ch' }}>
          Choose anyone from the queue to see their profile and Heather's running summary.
        </span>
      </div>
    );
  }

  const { patient, risk } = row;
  const profile = (fullPatient && fullPatient.patientProfile) || patient.patientProfile;
  const demographics = deriveDemographics(fullPatient ?? patient);
  const c = tierColor(risk.tier);

  return (
    <motion.div
      key={patient.id}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
      // On lg the card is stretched to match the right column, so fill it and
      // spread the tiles out to the full height instead of bunching at the top.
      className="flex w-full flex-col gap-4 lg:h-full lg:justify-between"
    >
      {/* Identity tile — name, risk, demographics, risk drivers */}
      <div
        className={`${TILE} overflow-hidden p-5`}
        style={{ ...TILE_STYLE, background: `linear-gradient(135deg, ${c.bg}, var(--cc-card) 72%)` }}
      >
        <div className="flex items-start gap-4">
          <Avatar text={initials(patient)} tier={risk.tier} size={56} />
          <div className="min-w-0 flex-1">
            <h3 className="cc-display truncate" style={{ fontSize: 22, fontWeight: 600, lineHeight: 1.2 }}>
              {patientName(patient)}
            </h3>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <RiskPill tier={risk.tier} score={risk.score} />
              <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                {typeof demographics.age === 'number' ? `${demographics.age}y` : 'Not recorded'}
                {demographics.dob ? ` · DOB ${demographics.dob}` : ''}
                {demographics.gender ? ` · ${demographics.gender}` : ''}
              </span>
            </div>
          </div>
        </div>

        {/* Risk drivers */}
        {risk.drivers.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-2">
            {risk.drivers.map((d) => (
              <span
                key={d}
                className="rounded-full px-3 py-1 text-[13px] font-medium"
                style={{ background: 'rgba(255,255,255,0.8)', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line)' }}
              >
                {d}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Quick actions */}
      <div className="grid grid-cols-3 gap-2">
        <ActionButton variant="ghost" onClick={() => navigate(`/clinician-dashboard/patient/${patient.id}`)} full>
          <ArrowUpRight size={16} /> Profile
        </ActionButton>
        <ActionButton
          variant="primary"
          onClick={async () => {
            if (shouldThrottleCall(patient.id)) {
              window.alert('Call already placed recently. Please wait a moment.');
              return;
            }
            try {
              await initiateCall(patient.id, 'Care Team');
              window.alert(`Calling ${patientName(patient)}…`);
            } catch (err) {
              console.error('Call failed', err);
              window.alert('Could not place the call.');
            }
          }}
          disabled={telephony.off}
          full
        >
          <Phone size={16} /> Call
        </ActionButton>
        <ActionButton
          variant="ghost"
          onClick={() => navigate(`/clinician-dashboard/patient/${patient.id}?action=message`)}
          disabled={telephony.off}
          full
        >
          <MessageSquare size={16} /> Text
        </ActionButton>
      </div>
      {telephony.off && (
        <p className="text-[12.5px]" style={{ color: 'var(--cc-ink-soft)' }}>
          {telephony.reason}
        </p>
      )}

      {/* Contact status + attempt history. Surfaces "unable to contact" after
          two unanswered attempts, with each attempt's date and outcome. */}
      {contact && contact.status !== 'no_attempts' && <ContactStatusCard contact={contact} />}

      {/* Heather's summary now lives in its own dashboard row (HeatherSummaryCard),
          so it is no longer rendered inside this card. */}

      {/* Profile snapshot */}
      {profile && (profile.socialContext || profile.caseManagerNotes || profile.emotionalState) && (
        <div className={`${TILE} p-5`} style={TILE_STYLE}>
          <div className="mb-3 flex items-center gap-2.5">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
              style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
            >
              <HeartPulse size={15} />
            </span>
            <h4 className="cc-display" style={{ fontSize: 16, fontWeight: 600 }}>Care context</h4>
          </div>
          <div className="flex flex-col gap-4 text-sm" style={{ color: 'var(--cc-ink)', lineHeight: 1.55 }}>
            {profile.emotionalState && (
              <Field label="Emotional state" value={profile.emotionalState} />
            )}
            {profile.socialContext && <Field label="Social context" value={profile.socialContext} />}
            {profile.caseManagerNotes && <Field label="CM notes" value={profile.caseManagerNotes} />}
          </div>
        </div>
      )}

      <div className="flex items-center justify-center gap-1.5 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
        <ShieldCheck size={14} aria-hidden /> Summaries generated from consented interactions
      </div>
    </motion.div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="cc-eyebrow mb-1">{label}</div>
      <p className="break-words">{value}</p>
    </div>
  );
}

function formatAttemptDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
    ' · ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/**
 * Contact status + attempt history. "Unable to contact" reads in the deepened
 * coral; ongoing attempts in sand. Each attempt row shows its date and a
 * "Reached" / "Called - no answer" label — pill/icon styling, no left strokes.
 */
function ContactStatusCard({ contact }: { contact: ContactSummary }) {
  const unable = contact.status === 'unable_to_contact';
  const accent = unable
    ? { fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)' }
    : contact.status === 'reached'
      ? { fg: 'var(--cc-green)', bg: 'var(--cc-green-bg)' }
      : { fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' };

  return (
    <div className={`${TILE} p-5`} style={TILE_STYLE}>
      <div className="mb-3 flex items-center gap-2.5">
        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
          style={{ background: accent.bg, color: accent.fg }}
        >
          {unable ? <PhoneOff size={15} /> : contact.status === 'reached' ? <PhoneCall size={15} /> : <PhoneMissed size={15} />}
        </span>
        <span
          className="text-[13px] font-bold uppercase"
          style={{ color: accent.fg, letterSpacing: '0.06em' }}
        >
          {CONTACT_STATUS_LABEL[contact.status]}
        </span>
        {unable && (
          <span className="cc-mono text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
            {contact.unansweredStreak} unanswered
          </span>
        )}
      </div>
      <div className="flex flex-col">
        {contact.attempts.slice(0, 4).map((a, idx) => (
          <div
            key={a.callSid}
            className="flex items-center justify-between gap-3 py-2 text-[13px]"
            style={{ borderTop: idx === 0 ? undefined : '1px solid var(--cc-line)' }}
          >
            <span className="cc-mono" style={{ color: 'var(--cc-ink-soft)' }}>{formatAttemptDate(a.at)}</span>
            <span
              className="text-right font-semibold"
              style={{ color: a.outcome === 'reached' ? 'var(--cc-green)' : a.outcome === 'no_answer' ? 'var(--cc-amber)' : 'var(--cc-ink-soft)' }}
            >
              {a.label}
            </span>
          </div>
        ))}
        {contact.attempts.length > 4 && (
          <span className="cc-mono pt-2 text-xs" style={{ color: 'var(--cc-ink-soft)', borderTop: '1px solid var(--cc-line)' }}>
            +{contact.attempts.length - 4} earlier attempts
          </span>
        )}
      </div>
    </div>
  );
}
