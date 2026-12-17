import { useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { api, createMedication, type Medication } from '../../api';

interface EditMedicationModalProps {
  /** The medicine to edit; absent = add a new one for `patientId` (Nov 6, 2026). */
  medication?: Medication;
  patientId?: string;
  onClose: () => void;
  /** Called after a successful save or discontinue so the parent can refresh the meds list. */
  onSaved: () => void;
}

/**
 * Small edit modal for a single medication (CC-8), following the
 * EditPatientModal house pattern: portal overlay, white card, labeled inputs,
 * Cancel/Save footer. Discontinue is a separate confirmed action that
 * soft-deletes (isActive=false) via DELETE /api/medications/:id.
 */
export default function EditMedicationModal({ medication, patientId, onClose, onSaved }: EditMedicationModalProps) {
  const adding = !medication;
  const [medicationName, setMedicationName] = useState(medication?.medicationName || '');
  const [dosage, setDosage] = useState(medication?.dosage || '');
  const [frequency, setFrequency] = useState(medication?.frequency || '');
  // A new medicine from this visit is the kind Heather goes over on the call.
  const [newFromVisit, setNewFromVisit] = useState(true);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDiscontinue, setConfirmingDiscontinue] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!medicationName.trim()) {
      setError('Medication name is required');
      return;
    }
    setLoading(true);
    setError(null);

    try {
      if (!medication) {
        if (!patientId) throw new Error('No patient to add the medication to');
        await createMedication(
          patientId,
          medicationName.trim(),
          dosage.trim() || undefined,
          frequency.trim() || undefined,
          newFromVisit ? 'start' : undefined
        );
        onSaved();
        onClose();
        return;
      }
      // Only send fields that actually changed so the audit trail stays clean.
      const updates: {
        medicationName?: string;
        dosage?: string | null;
        frequency?: string | null;
      } = {};
      if (medicationName.trim() !== (medication.medicationName || '')) {
        updates.medicationName = medicationName.trim();
      }
      if (dosage.trim() !== (medication.dosage || '')) {
        updates.dosage = dosage.trim() || null;
      }
      if (frequency.trim() !== (medication.frequency || '')) {
        updates.frequency = frequency.trim() || null;
      }

      if (Object.keys(updates).length > 0) {
        await api.updateMedication(medication.id, updates);
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update medication');
    } finally {
      setLoading(false);
    }
  };

  const handleDiscontinue = async () => {
    if (!medication) return;
    setLoading(true);
    setError(null);
    try {
      await api.discontinueMedication(medication.id);
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to discontinue medication');
      setLoading(false);
    }
  };

  // Same modal chrome + field system as EditPatientModal.
  const inputClass = "h-10 w-full rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 text-sm text-[var(--cc-ink)] disabled:bg-gray-50 disabled:text-[var(--cc-ink-soft)]";
  const labelClass = "mb-1.5 block text-[13px] font-semibold text-[var(--cc-slate)]";

  const modal = (
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-medication-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <h2 id="edit-medication-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">{adding ? 'Add Medication' : 'Edit Medication'}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
          >
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="cc-scroll min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <div>
            <label className={labelClass}>Medication Name</label>
            <input
              type="text"
              value={medicationName}
              onChange={(e) => setMedicationName(e.target.value)}
              className={inputClass}
              placeholder="e.g. Furosemide"
              maxLength={100}
              required
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Dosage</label>
              <input
                type="text"
                value={dosage}
                onChange={(e) => setDosage(e.target.value)}
                className={inputClass}
                placeholder="e.g. 40mg"
                maxLength={50}
              />
            </div>
            <div>
              <label className={labelClass}>Frequency</label>
              <input
                type="text"
                value={frequency}
                onChange={(e) => setFrequency(e.target.value)}
                className={inputClass}
                placeholder="e.g. Once daily"
                maxLength={50}
              />
            </div>
          </div>

          {error && (
            <div className="cc-banner cc-banner--error" role="alert">{error}</div>
          )}

          {adding && (
            <label className="flex items-start gap-2.5 text-sm text-[var(--cc-ink)]">
              <input
                type="checkbox"
                checked={newFromVisit}
                onChange={(e) => setNewFromVisit(e.target.checked)}
                className="mt-0.5 h-4 w-4"
              />
              <span>
                New from this visit
                <span className="block text-[13px] text-[var(--cc-ink-soft)]">
                  Heather goes over new medicines on the call. Leave unticked for a medicine they were already taking.
                </span>
              </span>
            </label>
          )}

          {/* Discontinue — confirmed, soft-delete */}
          {medication && (
          <div className="rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-4">
            {confirmingDiscontinue ? (
              <div className="space-y-3">
                <p className="text-sm leading-relaxed text-[var(--cc-ink-soft)]">
                  Discontinue <span className="font-semibold text-[var(--cc-slate)]">{medication.medicationName}</span>?
                  It will be removed from the active list, and Heather will stop asking about it
                  on future calls. The record is kept for history.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDiscontinue}
                    disabled={loading}
                    className="cc-btn cc-btn--danger min-h-[40px]"
                  >
                    {loading ? 'Discontinuing…' : 'Yes, discontinue'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingDiscontinue(false)}
                    disabled={loading}
                    className="cc-btn min-h-[40px]"
                  >
                    Keep medication
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDiscontinue(true)}
                disabled={loading}
                className="inline-flex min-h-[32px] items-center text-sm font-semibold text-[var(--cc-red)] hover:underline"
              >
                Discontinue this medication…
              </button>
            )}
          </div>
          )}

          </div>

          <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
            <button
              type="button"
              onClick={onClose}
              className="cc-btn min-h-[40px]"
              disabled={loading}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading || confirmingDiscontinue}
              className="cc-btn cc-btn--primary min-h-[40px]"
            >
              {loading ? 'Saving…' : adding ? 'Add Medication' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
