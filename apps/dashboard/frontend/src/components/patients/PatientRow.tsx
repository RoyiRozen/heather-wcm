import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Mail, MessageSquare, Pencil, Phone } from 'lucide-react';
import type { Patient } from '../../api';
import { Avatar } from '../command-center/primitives';
import InitiateCallModal from '../InitiateCallModal';
import SendMessageModal from '../SendMessageModal';
import SendEmailModal from '../SendEmailModal';
import EditPatientModal from './EditPatientModal';
import { useTelephony } from '../../lib/telephony';

interface PatientRowProps {
  patient: Patient;
  onUpdate: () => void;
}

function getDisplayName(patient: Patient): string {
  const fullName = `${patient.firstName || ''} ${patient.lastName || ''}`.trim();
  return fullName || patient.phone;
}

function getInitials(patient: Patient): string {
  const first = (patient.firstName || '').trim();
  const last = (patient.lastName || '').trim();
  if (first && last) return `${first[0]}${last[0]}`.toUpperCase();
  if (first) return first.slice(0, 2).toUpperCase();
  if (last) return last.slice(0, 2).toUpperCase();
  return 'PT';
}

function formatDate(date: string | null | undefined, fallback: string): string {
  if (!date) return fallback;
  return new Date(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function getJourneyLabel(patient: Patient): { label: string; tone: string } {
  if (!patient.status || patient.status === 'Not Assigned') {
    return {
      label: 'Journey Pending',
      // Watch sand — waiting on a journey
      tone: 'bg-[var(--cc-amber-bg)] text-[#946237]',
    };
  }

  return {
    label: patient.status,
    tone: 'bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deeper)]',
  };
}

const iconButton =
  'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--cc-line-strong)] bg-white text-[var(--cc-slate)] transition-colors hover:border-[var(--cc-sky-deep)] hover:bg-[#f3f8fd] disabled:cursor-not-allowed disabled:opacity-40';

export default function PatientRow({ patient, onUpdate }: PatientRowProps) {
  // Phone off for this site (TELEPHONY=off, WCM Phase I).
  const telephony = useTelephony();
  const [showCallModal, setShowCallModal] = useState(false);
  const [showMessageModal, setShowMessageModal] = useState(false);
  const [showEmailModal, setShowEmailModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);

  const journey = getJourneyLabel(patient);

  const openPatient = () => {
    window.history.pushState({}, '', `/patient/${patient.id}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const modalPortal = (node: ReactNode) =>
    typeof document !== 'undefined' ? createPortal(node, document.body) : null;

  return (
    <>
      <tr className="h-16 cursor-pointer transition-colors hover:bg-[#f3f8fd]" onClick={openPatient}>
        <td className="px-4 py-3">
          <div className="flex items-center gap-3">
            <Avatar text={getInitials(patient)} size={40} />
            <div className="min-w-0">
              <p className="truncate text-[15px] font-medium text-[var(--cc-ink)]">{getDisplayName(patient)}</p>
              <p className="cc-mono truncate text-[13px] text-[var(--cc-ink-soft)]">{patient.phone}</p>
            </div>
          </div>
        </td>
        <td className="px-4 py-3">
          <span className={`inline-block max-w-full truncate rounded-full px-2.5 py-1 align-middle text-xs font-semibold ${journey.tone}`}>
            {journey.label}
          </span>
        </td>
        <td className="cc-mono px-4 py-3 text-sm text-[var(--cc-ink-soft)]">{formatDate(patient.nextScheduledAt, 'None scheduled')}</td>
        <td className="cc-mono px-4 py-3 text-sm text-[var(--cc-ink-soft)]">{formatDate(patient.lastContactAt, 'Not recorded')}</td>
        <td className="px-4 py-3">
          <div className="flex items-center justify-end gap-2" onClick={(event) => event.stopPropagation()}>
            <button type="button" onClick={openPatient} className="cc-btn cc-btn--sm min-h-[36px]">
              Open
            </button>
            <button
              type="button"
              onClick={() => setShowMessageModal(true)}
              disabled={telephony.off}
              className={iconButton}
              aria-label={`Send SMS to ${getDisplayName(patient)}`}
              title={telephony.reason ?? 'SMS'}
            >
              <MessageSquare size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setShowCallModal(true)}
              disabled={telephony.off}
              className={iconButton}
              aria-label={`Call ${getDisplayName(patient)}`}
              title={telephony.reason ?? 'Call'}
            >
              <Phone size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setShowEmailModal(true)}
              disabled={!patient.email}
              aria-label={`Email ${getDisplayName(patient)}`}
              title={patient.email ? `Email ${getDisplayName(patient)}` : 'Add a patient email to enable email outreach'}
              className={iconButton}
            >
              <Mail size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setShowEditModal(true)}
              className={iconButton}
              aria-label="Edit patient"
              title="Edit patient"
            >
              <Pencil size={16} aria-hidden="true" />
            </button>
          </div>
        </td>
      </tr>

      {showCallModal &&
        modalPortal(
          <InitiateCallModal
            patient={patient}
            onClose={() => setShowCallModal(false)}
            onInitiate={() => {
              setShowCallModal(false);
              onUpdate();
            }}
          />
        )}

      {showMessageModal &&
        modalPortal(
          <SendMessageModal
            patient={patient}
            onClose={() => setShowMessageModal(false)}
            onSend={() => {
              setShowMessageModal(false);
              onUpdate();
            }}
          />
        )}

      {showEmailModal &&
        patient.email &&
        modalPortal(
          <SendEmailModal
            patient={patient}
            onClose={() => setShowEmailModal(false)}
            onSend={() => {
              setShowEmailModal(false);
              onUpdate();
            }}
          />
        )}

      {showEditModal &&
        modalPortal(
          <EditPatientModal
            patient={patient}
            onClose={() => setShowEditModal(false)}
            onSaved={() => {
              setShowEditModal(false);
              onUpdate();
            }}
          />
        )}
    </>
  );
}
