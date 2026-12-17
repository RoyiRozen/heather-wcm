/**
 * One line of a call transcript, the way the clinician dashboard shows it:
 * Heather on the left with her mark, the patient on the right with their
 * initials, an eyebrow label over each bubble.
 *
 * Shared by the patient profile's transcript viewer and the /try tester page
 * (Dec 7, 2026), so both read a call the same way. Needs the command-center
 * tokens: render it inside `.cc-root` or `.cc-portal`.
 */
import type { ReactNode } from 'react';
import { Sparkles } from 'lucide-react';
import { Avatar } from '../command-center/primitives';
import type { RiskTier } from '../../lib/command-center/riskScoring';
import '../../lib/command-center/tokens.css';

export function TranscriptBubble({
  role,
  text,
  patientInitials,
  patientTier,
  patientLabel = 'Patient',
  onClick,
  clickLabel,
  ring,
  children,
}: {
  role: 'user' | 'assistant' | string;
  text: string;
  patientInitials: string;
  patientTier?: RiskTier;
  /** The word over the patient's bubbles ("Patient" on the dashboard). */
  patientLabel?: string;
  /** Makes the bubble a button (the tester page grades a line this way). */
  onClick?: () => void;
  clickLabel?: string;
  /** An outline color (for example a grade's color). */
  ring?: string;
  /** Shown inside the bubble, under the words. */
  children?: ReactNode;
}) {
  const isPatient = role === 'user';
  const avatar = isPatient ? (
    <Avatar text={patientInitials} tier={patientTier} size={32} />
  ) : (
    <span
      className="flex h-8 w-8 shrink-0 items-center justify-center"
      style={{ borderRadius: 10, background: 'rgba(111,110,168,0.16)', color: 'var(--cc-lavender-deep)' }}
    >
      <Sparkles size={15} />
    </span>
  );

  const bubbleStyle = {
    padding: '10px 14px',
    fontSize: 15,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap' as const,
    textAlign: 'left' as const,
    background: isPatient ? 'var(--cc-sky-deep)' : 'var(--cc-card)',
    color: isPatient ? '#fff' : 'var(--cc-ink)',
    border: isPatient ? 'none' : '1px solid var(--cc-line)',
    boxShadow: ring ? `0 0 0 2px ${ring}` : 'var(--cc-shadow-sm)',
  };
  const bubbleClass = isPatient ? 'rounded-2xl rounded-tr-sm' : 'rounded-2xl rounded-tl-sm';
  const body = (
    <>
      {text}
      {children}
    </>
  );

  return (
    <div className={`flex w-full items-start gap-2.5 ${isPatient ? 'flex-row-reverse' : 'flex-row'}`}>
      {avatar}
      <div className="flex max-w-[78%] flex-col" style={{ alignItems: isPatient ? 'flex-end' : 'flex-start' }}>
        <span className="cc-eyebrow mb-1 px-0.5">{isPatient ? patientLabel : 'Heather'}</span>
        {onClick ? (
          <button type="button" onClick={onClick} aria-label={clickLabel} className={`${bubbleClass} transition active:scale-[0.985]`} style={bubbleStyle}>
            {body}
          </button>
        ) : (
          <div className={bubbleClass} style={bubbleStyle}>
            {body}
          </div>
        )}
      </div>
    </div>
  );
}
