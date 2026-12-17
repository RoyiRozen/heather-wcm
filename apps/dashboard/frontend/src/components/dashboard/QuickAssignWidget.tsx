import { useMemo, useState } from 'react';
import { ArrowRight, Route, Search, UserCheck } from 'lucide-react';
import { type Patient } from '../../api';
import { CardHeader, Spinner } from '../command-center/primitives';

interface QuickAssignWidgetProps {
  patients: Patient[];
  loading: boolean;
  onViewAll: () => void;
}

function getInitials(firstName?: string, lastName?: string): string {
  const first = (firstName || '').trim();
  const last = (lastName || '').trim();

  if (first && last) return `${first[0]}${last[0]}`.toUpperCase();
  if (first) return first.slice(0, 2).toUpperCase();
  if (last) return last.slice(0, 2).toUpperCase();
  return 'PT';
}

// Pale brand tints for the fill, deepened forms for the initials (contrast rule).
const AVATAR_PALETTE: Array<{ bg: string; fg: string }> = [
  { bg: '#FBE7E0', fg: '#B04431' },
  { bg: '#E6F1FB', fg: '#3F6589' },
  { bg: '#F8EADB', fg: '#946237' },
  { bg: '#E5F0EA', fg: '#3F725D' },
  { bg: '#EDEDF6', fg: '#6F6EA8' },
];

function pickAvatarSwatch(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function formatCreatedAt(date: string): string {
  return new Date(date).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function openJourney(patientId: string) {
  // Journeys are auto-assigned by health system / department; open the summary.
  window.history.pushState({}, '', `/patient/${patientId}?tab=summary`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export default function QuickAssignWidget({
  patients,
  loading,
  onViewAll,
}: QuickAssignWidgetProps) {
  const [search, setSearch] = useState('');

  const needsJourney = useMemo(() => {
    const pending = patients.filter((patient) => !patient.status || patient.status === 'Not Assigned');
    const normalizedSearch = search.trim().toLowerCase();

    const filtered = normalizedSearch
      ? pending.filter((patient) => {
          const fullName = `${patient.firstName || ''} ${patient.lastName || ''}`.trim().toLowerCase();
          return fullName.includes(normalizedSearch) || patient.phone.toLowerCase().includes(normalizedSearch);
        })
      : pending;

    return filtered
      .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime())
      .slice(0, 8);
  }, [patients, search]);

  const journeyIcon = <Route size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden="true" />;

  if (loading) {
    return (
      <div className="cc-card h-full p-6">
        <CardHeader className="min-h-[36px] [&>h3]:mb-0" icon={journeyIcon} title="Patient Journey" />
        <Spinner />
      </div>
    );
  }

  return (
    <div className="cc-card flex h-full flex-col p-6">
      <CardHeader className="min-h-[36px] [&>h3]:mb-0"
        icon={journeyIcon}
        title="Patient Journey"
        action={
          <button type="button" onClick={onViewAll} className="cc-btn cc-btn--sm min-h-[36px]">
            View Patients
          </button>
        }
      />
      <p className="mt-2 text-sm leading-6 text-[var(--cc-ink-soft)]">
        Review each patient here and confirm the recommended journey from one clear workflow.
      </p>

      <div className="relative mb-5 mt-4">
        <Search
          size={16}
          className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--cc-ink-soft)]"
          aria-hidden="true"
        />
        <input
          type="text"
          placeholder="Search patients waiting for journey setup..."
          aria-label="Search patients waiting for journey setup"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="h-11 w-full rounded-xl border border-[var(--cc-line-strong)] bg-white pl-10 pr-4 text-sm text-[var(--cc-ink)]"
        />
      </div>

      {needsJourney.length === 0 ? (
        <div className="cc-empty flex-1 justify-center rounded-xl border border-dashed border-[var(--cc-line-strong)]">
          <UserCheck size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden="true" />
          <strong>Everyone with current visibility already has a journey set up.</strong>
          <span>New enrollments that skip confirmation will appear here automatically.</span>
        </div>
      ) : (
        <div className="cc-scroll grid max-h-[640px] grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-4 overflow-y-auto pr-1">
          {needsJourney.map((patient) => {
            const name = `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || patient.phone;
            const swatch = pickAvatarSwatch(patient.id || name);

            return (
              <div
                key={patient.id}
                className="group flex flex-col justify-between rounded-[14px] border border-[var(--cc-line)] bg-white p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-[var(--cc-sky-deep)] hover:shadow-[var(--cc-shadow-md)]"
              >
                <div>
                  <div className="flex items-center gap-3">
                    <div
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[14px] text-sm font-semibold"
                      style={{ backgroundColor: swatch.bg, color: swatch.fg }}
                    >
                      {getInitials(patient.firstName, patient.lastName)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[15px] font-semibold text-[var(--cc-ink)]">{name}</p>
                      <p className="mt-0.5 text-[13px] text-[var(--cc-ink-soft)]">Added {formatCreatedAt(patient.createdAt)}</p>
                    </div>
                  </div>

                  <dl className="mt-4 space-y-2 text-[13px]">
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-[var(--cc-ink-soft)]">Phone</dt>
                      <dd className="cc-mono truncate font-medium text-[var(--cc-ink)]">{patient.phone}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-[var(--cc-ink-soft)]">Journey</dt>
                      <dd className="rounded-full bg-[var(--cc-amber-bg)] px-2.5 py-1 text-xs font-semibold text-[#946237]">
                        {patient.status || 'Not Assigned'}
                      </dd>
                    </div>
                    {patient.diseasePhase && (
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-[var(--cc-ink-soft)]">Condition</dt>
                        <dd className="truncate font-medium capitalize text-[var(--cc-ink)]">{patient.diseasePhase.replace(/-/g, ' ')}</dd>
                      </div>
                    )}
                  </dl>
                </div>

                <button
                  type="button"
                  onClick={() => openJourney(patient.id)}
                  className="cc-btn mt-4 min-h-[40px] w-full"
                >
                  Open Patient
                  <ArrowRight size={16} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
