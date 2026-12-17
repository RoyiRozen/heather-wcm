/**
 * Patient Profile Summary Component
 * Displays comprehensive patient information including:
 * - Social context
 * - Background information
 * - Family situation
 * - Case manager notes
 * - Emotional/psychological state
 * - Past needs and history
 * - Clinical context (medications, hospitalizations, etc.)
 */

import { useState } from 'react';
import {
  AlertTriangle,
  Ambulance,
  BookOpen,
  ClipboardList,
  HeartHandshake,
  MessageCircleHeart,
  Pill,
  Stethoscope,
  Target,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { CardHeader } from './command-center/primitives';

type Accent = 'sky' | 'lavender' | 'coral' | 'sand' | 'sage' | 'neutral';

/** Deepened accent for the icon, pale tint for the chip fill (fills only). */
const ACCENT: Record<Accent, { fg: string; bg: string }> = {
  sky: { fg: 'var(--cc-sky-deep, #4E7BA6)', bg: 'var(--cc-sky-bg, #EAF3FC)' },
  lavender: { fg: 'var(--cc-lavender-deep, #6F6EA8)', bg: 'var(--cc-lavender-bg, #EEEEF6)' },
  coral: { fg: 'var(--cc-red, #D2553F)', bg: 'var(--cc-red-bg, #FBE7E0)' },
  sand: { fg: 'var(--cc-amber, #B57A43)', bg: 'var(--cc-amber-bg, #F8EADB)' },
  sage: { fg: 'var(--cc-green, #4E8C73)', bg: 'var(--cc-green-bg, #E5F0EA)' },
  neutral: { fg: 'var(--cc-ink-soft, #4b5563)', bg: 'var(--cc-paper-2, #f1efe8)' },
};

interface PatientProfile {
  socialContext?: string;
  backgroundInfo?: string;
  familyInfo?: string;
  caseManagerNotes?: string;
  emotionalState?: string;
  pastNeeds?: string;
  lastUpdated?: string;
  updatedBy?: string;
  // New fields
  diseasePhase?: string;
  ejectionFraction?: string;
  medications?: string[];
  recentHospitalizations?: Array<{ date: string; reason: string }>;
  keyConcerns?: string[];
}

interface PatientProfileSummaryProps {
  profile?: PatientProfile;
  patientName?: string;
}

export default function PatientProfileSummary({
  profile,
  patientName = 'Patient',
}: PatientProfileSummaryProps) {
  const [isExpanded, setIsExpanded] = useState(false);

  // Don't show if no profile data
  if (!profile || !Object.values(profile).some(v => v)) {
    return null;
  }

  const sections = [
    {
      title: 'Clinical Status',
      content: (profile.diseasePhase || profile.ejectionFraction) ? (
        <div className="space-y-2">
          {profile.diseasePhase && (
            <div>
              <span className="font-medium " style={{ color: 'var(--cc-ink, #1f2b37)' }}>Disease Phase:</span>{' '}
              <span className="capitalize">{profile.diseasePhase.replace(/-/g, ' ')}</span>
            </div>
          )}
          {profile.ejectionFraction && (
            <div>
              <span className="font-medium" style={{ color: 'var(--cc-ink, #1f2b37)' }}>Ejection Fraction:</span> {profile.ejectionFraction}
            </div>
          )}
        </div>
      ) : null,
      Icon: Stethoscope as LucideIcon,
      accent: 'coral' as Accent,
    },
    {
      title: 'Medications',
      content: profile.medications?.length ? (
        <ul className="list-disc list-inside space-y-1">
          {profile.medications.map((med, i) => (
            <li key={i}>{med}</li>
          ))}
        </ul>
      ) : null,
      Icon: Pill as LucideIcon,
      accent: 'lavender' as Accent,
    },
    {
      title: 'Key Concerns',
      content: profile.keyConcerns?.length ? (
        <ul className="list-disc list-inside space-y-1">
          {profile.keyConcerns.map((concern, i) => (
            <li key={i}>{concern}</li>
          ))}
        </ul>
      ) : null,
      Icon: AlertTriangle as LucideIcon,
      accent: 'sand' as Accent,
    },
    {
      title: 'Recent Hospitalizations',
      content: profile.recentHospitalizations?.length ? (
        <ul className="space-y-2">
          {profile.recentHospitalizations.map((hosp, i) => (
            <li key={i} className="text-sm">
              <span className="font-semibold" style={{ color: 'var(--cc-ink, #1f2b37)' }}>{hosp.date}:</span> {hosp.reason}
            </li>
          ))}
        </ul>
      ) : null,
      Icon: Ambulance as LucideIcon,
      accent: 'coral' as Accent,
    },
    {
      title: 'Social Context',
      content: profile.socialContext,
      Icon: Users as LucideIcon,
      accent: 'sky' as Accent,
    },
    {
      title: 'Background',
      content: profile.backgroundInfo,
      Icon: BookOpen as LucideIcon,
      accent: 'lavender' as Accent,
    },
    {
      title: 'Family',
      content: profile.familyInfo,
      Icon: HeartHandshake as LucideIcon,
      accent: 'neutral' as Accent,
    },
    {
      title: 'Emotional State',
      content: profile.emotionalState,
      Icon: MessageCircleHeart as LucideIcon,
      accent: 'sage' as Accent,
    },
    {
      title: 'Past Needs & History',
      content: profile.pastNeeds,
      Icon: Target as LucideIcon,
      accent: 'sky' as Accent,
    },
    {
      title: 'Case Manager Notes',
      content: profile.caseManagerNotes,
      Icon: ClipboardList as LucideIcon,
      accent: 'lavender' as Accent,
    },
  ].filter(s => s.content);

  if (sections.length === 0) {
    return null;
  }

  return (
    <section className="cc-card p-6">
      <CardHeader
        icon={<ClipboardList size={16} style={{ color: 'var(--cc-lavender-deep, #6F6EA8)' }} aria-hidden />}
        title="Patient Profile Summary"
        count={`${sections.length} ${sections.length === 1 ? 'section' : 'sections'}`}
        collapsible
        open={isExpanded}
        onToggle={() => setIsExpanded(!isExpanded)}
      />
      <p className="mt-1 text-[13px]" style={{ color: 'var(--cc-ink-soft, #4b5563)' }}>
        Comprehensive background and context
      </p>

      {/* Expanded Content */}
      {isExpanded && (
        <div className="mt-5 flex flex-col gap-3 animate-fadeIn">
          {sections.map((section, idx) => {
            const accent = ACCENT[section.accent];
            const { Icon } = section;
            return (
              <div
                key={idx}
                className="flex items-start gap-4 rounded-xl p-4"
                style={{ border: '1px solid var(--cc-line, #e5e7eb)', background: 'var(--cc-card, #fff)' }}
              >
                <span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                  style={{ background: accent.bg, color: accent.fg }}
                  aria-hidden
                >
                  <Icon size={18} />
                </span>
                <div className="min-w-0 flex-1">
                  <h4 className="text-[15px] font-semibold" style={{ color: 'var(--cc-ink, #1f2b37)' }}>
                    {section.title}
                  </h4>
                  <div
                    className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-6"
                    style={{ color: 'var(--cc-ink-soft, #4b5563)' }}
                  >
                    {section.content}
                  </div>
                </div>
              </div>
            );
          })}

          {/* Last Updated Info */}
          {(profile.lastUpdated || profile.updatedBy) && (
            <p
              className="mt-1 pt-4 text-[13px]"
              style={{ borderTop: '1px solid var(--cc-line, #e5e7eb)', color: 'var(--cc-ink-soft, #4b5563)' }}
            >
              {profile.updatedBy && (
                <>
                  <span className="font-medium">Last updated by:</span> {profile.updatedBy}
                </>
              )}
              {profile.lastUpdated && (
                <>
                  {profile.updatedBy && ' • '}
                  {new Date(profile.lastUpdated).toLocaleDateString()}
                </>
              )}
            </p>
          )}
        </div>
      )}

      {/* Collapsed Preview */}
      {!isExpanded && (
        <div className="mt-4 flex flex-wrap gap-2">
          {sections.map((section, idx) => {
            const { Icon } = section;
            return (
              <span
                key={idx}
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px] font-medium"
                style={{
                  border: '1px solid var(--cc-line, #e5e7eb)',
                  background: 'var(--cc-paper-2, #f1efe8)',
                  color: 'var(--cc-ink-soft, #4b5563)',
                }}
              >
                <Icon size={13} style={{ color: ACCENT[section.accent].fg }} aria-hidden />
                {section.title}
              </span>
            );
          })}
        </div>
      )}
    </section>
  );
}
