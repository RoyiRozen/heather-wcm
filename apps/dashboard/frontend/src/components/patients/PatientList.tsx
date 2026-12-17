import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, UserPlus, Users } from 'lucide-react';
import type { Patient } from '../../api';
import PatientRow from './PatientRow';

interface PatientListProps {
  patients: Patient[];
  onPatientUpdate: () => void;
  onAddPatient?: () => void;
}

type SortKey = 'name' | 'status' | 'nextTouchpoint' | 'lastContact';
type SortDirection = 'asc' | 'desc';

function SortButton({
  label,
  sortKey,
  currentSortKey,
  direction,
  onSort,
  onDirection,
}: {
  label: string;
  sortKey: SortKey;
  currentSortKey: SortKey | null;
  direction: SortDirection;
  onSort: (key: SortKey) => void;
  onDirection: (fn: (direction: SortDirection) => SortDirection) => void;
}) {
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1.5 uppercase tracking-[0.08em] transition-colors hover:text-[var(--cc-slate)]"
      onClick={() => {
        if (currentSortKey !== sortKey) {
          onSort(sortKey);
          onDirection(() => 'asc');
          return;
        }
        onDirection((current) => (current === 'asc' ? 'desc' : 'asc'));
      }}
    >
      {label}
      {currentSortKey === sortKey ? (
        direction === 'asc' ? (
          <ArrowUp size={12} style={{ color: 'var(--cc-sky-deep)' }} aria-label="sorted ascending" />
        ) : (
          <ArrowDown size={12} style={{ color: 'var(--cc-sky-deep)' }} aria-label="sorted descending" />
        )
      ) : (
        <ArrowUpDown size={12} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden="true" />
      )}
    </button>
  );
}

export default function PatientList({ patients, onPatientUpdate, onAddPatient }: PatientListProps) {
  const [sortKey, setSortKey] = useState<SortKey | null>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');

  const sortedPatients = useMemo(() => {
    if (!sortKey) return patients;

    const direction = sortDirection === 'asc' ? 1 : -1;

    return [...patients].sort((left, right) => {
      let a: string | number = '';
      let b: string | number = '';

      switch (sortKey) {
        case 'name':
          a = `${left.firstName || ''} ${left.lastName || ''}`.trim().toLowerCase() || left.phone;
          b = `${right.firstName || ''} ${right.lastName || ''}`.trim().toLowerCase() || right.phone;
          break;
        case 'status':
          a = left.status || 'Not Assigned';
          b = right.status || 'Not Assigned';
          break;
        case 'nextTouchpoint':
          a = left.nextScheduledAt ? new Date(left.nextScheduledAt).getTime() : Number.MAX_SAFE_INTEGER;
          b = right.nextScheduledAt ? new Date(right.nextScheduledAt).getTime() : Number.MAX_SAFE_INTEGER;
          break;
        case 'lastContact':
          a = left.lastContactAt ? new Date(left.lastContactAt).getTime() : 0;
          b = right.lastContactAt ? new Date(right.lastContactAt).getTime() : 0;
          break;
      }

      if (a < b) return -1 * direction;
      if (a > b) return 1 * direction;
      return 0;
    });
  }, [patients, sortDirection, sortKey]);

  if (patients.length === 0) {
    return (
      <div className="cc-card">
        <div className="cc-empty">
          <Users size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden="true" />
          <strong>No patients found</strong>
          <span>Try adjusting your filters.</span>
          {onAddPatient && (
            <button type="button" onClick={onAddPatient} className="cc-btn mt-3 min-h-[40px]">
              <UserPlus size={16} aria-hidden="true" />
              Add patient
            </button>
          )}
        </div>
      </div>
    );
  }

  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase tracking-[0.08em] text-[var(--cc-ink-soft)]';

  return (
    <div className="cc-card overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[920px] table-fixed">
          <thead className="border-b border-[var(--cc-line)] bg-[#f8f9fa]">
            <tr>
              <th className={`${th} w-[30%]`}>
                <SortButton label="Patient" sortKey="name" currentSortKey={sortKey} direction={sortDirection} onSort={setSortKey} onDirection={setSortDirection} />
              </th>
              <th className={th}>
                <SortButton label="Journey Status" sortKey="status" currentSortKey={sortKey} direction={sortDirection} onSort={setSortKey} onDirection={setSortDirection} />
              </th>
              <th className={`${th} w-[15%]`}>
                <SortButton label="Next Touchpoint" sortKey="nextTouchpoint" currentSortKey={sortKey} direction={sortDirection} onSort={setSortKey} onDirection={setSortDirection} />
              </th>
              <th className={`${th} w-[13%]`}>
                <SortButton label="Last Contact" sortKey="lastContact" currentSortKey={sortKey} direction={sortDirection} onSort={setSortKey} onDirection={setSortDirection} />
              </th>
              <th className={`${th} w-[272px] !text-right`}>Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--cc-line)] bg-white">
            {sortedPatients.map((patient) => (
              <PatientRow key={patient.id} patient={patient} onUpdate={onPatientUpdate} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
