/**
 * Patient profile: the after-call summary texts for this patient
 * (FEATURE_PATIENT_SUMMARY). Self-hiding: nothing when the flag is off (404)
 * or the patient has none. The newest three show; the rest open on request.
 */
import { useCallback, useEffect, useState } from 'react';
import { MessageSquareText } from 'lucide-react';
import { getPatientSummariesForPatient, type PatientSummaryView } from '../../api/patient-summaries';
import { CARD_TITLE } from '../../lib/command-center/patientSummaries';
import { PatientSummaryCard } from './PatientSummaryCard';
import { CardHeader } from './primitives';

const SHOWN = 3;

export default function PatientSummariesSection({ patientId }: { patientId: string }) {
  const [enabled, setEnabled] = useState(true);
  const [rows, setRows] = useState<PatientSummaryView[]>([]);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await getPatientSummariesForPatient(patientId);
      setRows(res.summaries);
    } catch (error) {
      if ((error as { status?: number })?.status === 404) {
        setEnabled(false);
        setRows([]);
      }
    }
  }, [patientId]);

  useEffect(() => {
    setEnabled(true);
    setRows([]);
    setShowAll(false);
    void load();
  }, [patientId, load]);

  if (!enabled || rows.length === 0) return null;
  const visible = showAll ? rows : rows.slice(0, SHOWN);

  return (
    <div className="cc-card p-5 sm:p-6" id="summary-texts">
      <CardHeader
        icon={<MessageSquareText size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />}
        title={CARD_TITLE}
        count={rows.length}
      />
      <div className="mt-4 flex flex-col gap-3">
        {visible.map((row) => (
          <PatientSummaryCard
            key={row.id}
            summary={row}
            onChanged={(updated) => setRows((prev) => prev.map((r) => (r.id === updated.id ? updated : r)))}
          />
        ))}
      </div>
      {rows.length > SHOWN && (
        <button
          type="button"
          className="mt-3 text-[13px] font-semibold"
          style={{ color: 'var(--cc-sky-deep)' }}
          onClick={() => setShowAll((s) => !s)}
        >
          {showAll ? 'Show fewer' : `Show all ${rows.length}`}
        </button>
      )}
    </div>
  );
}
