/**
 * Disease Episode Section Component
 * Displays the patient's current position on the disease continuum
 */

import { Activity, HeartPulse, HelpCircle, ShieldCheck, type LucideIcon } from 'lucide-react';

interface DiseaseEpisodeSectionProps {
  diseasePhase?: string;
  diseasePhaseSince?: string;
}

interface PhaseInfo {
  label: string;
  description: string;
  /** Deepened brand accent for the icon + pill text (never the pale tint). */
  fg: string;
  /** Pale tint — fills only. */
  bg: string;
  Icon: LucideIcon;
}

const phaseInfo: Record<string, PhaseInfo> = {
  'post-acute-followup': {
    label: 'Post-Acute Follow-up',
    description: 'Patient is in the recovery phase following an acute event or hospitalization',
    fg: 'var(--cc-lavender-deep, #6F6EA8)',
    bg: 'var(--cc-lavender-bg, #EEEEF6)',
    Icon: Activity,
  },
  'active-disease': {
    label: 'Active Disease',
    description: 'Patient is managing active heart failure symptoms and treatment',
    fg: 'var(--cc-red, #D2553F)',
    bg: 'var(--cc-red-bg, #FBE7E0)',
    Icon: HeartPulse,
  },
  'preventive-wellness': {
    label: 'Preventive Wellness Phase',
    description: 'Patient is stable with focus on prevention and wellness maintenance',
    fg: 'var(--cc-green, #4E8C73)',
    bg: 'var(--cc-green-bg, #E5F0EA)',
    Icon: ShieldCheck,
  },
  'unknown': {
    label: 'Unknown',
    description: 'Disease phase has not been determined',
    fg: 'var(--cc-ink-soft, #4b5563)',
    bg: 'var(--cc-paper-2, #f1efe8)',
    Icon: HelpCircle,
  },
};

export default function DiseaseEpisodeSection({
  diseasePhase = 'unknown',
  diseasePhaseSince,
}: DiseaseEpisodeSectionProps) {
  const info = phaseInfo[diseasePhase] || phaseInfo['unknown'];

  const formatDate = (dateString?: string) => {
    if (!dateString) return null;
    try {
      return new Date(dateString).toLocaleDateString();
    } catch {
      return null;
    }
  };

  const since = formatDate(diseasePhaseSince);
  const { Icon } = info;

  return (
    <section className="cc-card p-5" aria-label="Disease phase">
      <div className="flex items-start gap-4">
        <span
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
          style={{ background: info.bg, color: info.fg }}
          aria-hidden
        >
          <Icon size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="cc-eyebrow">Disease phase</p>
            {since && (
              <span className="text-[13px]" style={{ color: 'var(--cc-ink-soft, #4b5563)' }}>
                Since {since}
              </span>
            )}
          </div>
          <h3 className="mt-1 break-words text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-ink, #1f2b37)' }}>
            {info.label}
          </h3>
          <p className="mt-1 text-sm leading-6" style={{ color: 'var(--cc-ink-soft, #4b5563)' }}>
            {info.description}
          </p>
        </div>
      </div>
    </section>
  );
}
