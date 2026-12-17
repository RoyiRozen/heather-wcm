import { useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { api, type Patient } from '../../api';
import PatientListUpload from '../PatientListUpload';
import { US_PHONE_HINT, US_PHONE_PLACEHOLDER } from '../../lib/us-phone';

interface AddPatientModalProps {
  onClose: () => void;
  onCreated: (patient?: Patient) => void;
}

export default function AddPatientModal({ onClose, onCreated }: AddPatientModalProps) {
  const [activeTab, setActiveTab] = useState<'manual' | 'upload'>('manual');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [language, setLanguage] = useState<'en' | 'es'>('en');
  const [dob, setDob] = useState('');
  const [dischargeDate, setDischargeDate] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const payload = {
        firstName: firstName.trim() || undefined,
        lastName: lastName.trim() || undefined,
        phone: phone.trim(),
        email: email.trim() || undefined,
        language,
        dischargeDate: dischargeDate || undefined,
        diagnosis: diagnosis.trim() || undefined,
        dob: dob || undefined,
      };

      const { patient } = await api.createPatient(payload);

      if (file) {
        await api.uploadDischargeSummary(patient.id, file);
      }

      onCreated(patient);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add patient');
    } finally {
      setLoading(false);
    }
  };

  // Same modal chrome + field system as EditPatientModal.
  const inputClass = "h-10 w-full rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 text-sm text-[var(--cc-ink)]";
  const labelClass = "mb-1.5 block text-[13px] font-semibold text-[var(--cc-slate)]";
  const tabClass = (active: boolean) =>
    `relative -mb-px min-h-[40px] border-b-2 px-1 text-sm font-semibold transition-colors ${active
      ? 'border-[var(--cc-slate)] text-[var(--cc-slate)]'
      : 'border-transparent text-[var(--cc-ink-soft)] hover:text-[var(--cc-slate)]'
    }`;

  const modal = (
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-patient-title"
    >
      <div className={`flex max-h-[85vh] w-full flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)] transition-all duration-200 ${activeTab === 'upload' ? 'max-w-3xl' : 'max-w-2xl'}`}>
        <div className="shrink-0 border-b border-[var(--cc-line)] px-6 pt-4">
          <div className="mb-2 flex items-center justify-between gap-4">
            <h2 id="add-patient-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">Add Patient</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
            >
              <X size={18} />
            </button>
          </div>

          <div className="flex gap-6" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'manual'}
              onClick={() => setActiveTab('manual')}
              className={tabClass(activeTab === 'manual')}
            >
              Manual Input
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'upload'}
              onClick={() => setActiveTab('upload')}
              className={tabClass(activeTab === 'upload')}
            >
              Upload List
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          {activeTab === 'manual' ? (
            <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
              <div className="cc-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className={labelClass}>First Name</label>
                  <input
                    type="text"
                    value={firstName}
                    onChange={(e) => setFirstName(e.target.value)}
                    className={inputClass}
                    required
                  />
                </div>
                <div>
                  <label className={labelClass}>Last Name</label>
                  <input
                    type="text"
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    className={inputClass}
                    required
                  />
                </div>
                <div>
                  <label className={labelClass}>Phone</label>
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder={US_PHONE_PLACEHOLDER}
                    className={inputClass}
                    required
                  />
                  <p className="mt-1 text-[12px] text-[var(--cc-ink-soft)]">{US_PHONE_HINT}</p>
                </div>
                <div>
                  <label className={labelClass}>Email</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="patient@example.com"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Language</label>
                  <select
                    value={language}
                    onChange={(e) => setLanguage(e.target.value as 'en' | 'es')}
                    className={inputClass}
                  >
                    <option value="en">English</option>
                    <option value="es">Spanish</option>
                  </select>
                </div>
                <div>
                  <label className={labelClass}>Date of Birth</label>
                  <input
                    type="date"
                    value={dob}
                    onChange={(e) => setDob(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Discharge Date</label>
                  <input
                    type="date"
                    value={dischargeDate}
                    onChange={(e) => setDischargeDate(e.target.value)}
                    className={inputClass}
                  />
                </div>
              </div>

              <div>
                <label className={labelClass}>Diagnosis / Condition</label>
                <textarea
                  value={diagnosis}
                  onChange={(e) => setDiagnosis(e.target.value)}
                  rows={3}
                  className="block w-full resize-y rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 py-2.5 text-sm leading-relaxed text-[var(--cc-ink)]"
                  placeholder="Heart failure, COPD, etc."
                />
              </div>

              <div>
                <label className={labelClass}>Discharge Summary (PDF/TXT/Image)</label>
                <input
                  type="file"
                  accept=".pdf,.txt,.png,.jpg,.jpeg,.webp"
                  onChange={(e) => setFile(e.target.files?.[0] || null)}
                  className="w-full text-sm text-[var(--cc-ink-soft)] file:mr-4 file:h-10 file:cursor-pointer file:rounded-[10px] file:border file:border-solid file:border-[var(--cc-line-strong)] file:bg-white file:px-4 file:text-sm file:font-semibold file:text-[var(--cc-slate)] hover:file:border-[var(--cc-sky-deep)]"
                />
              </div>

              {error && (
                <div className="cc-banner cc-banner--error" role="alert">{error}</div>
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
                  disabled={loading}
                  className="cc-btn cc-btn--primary min-h-[40px]"
                >
                  {loading ? 'Saving…' : 'Save Patient'}
                </button>
              </div>
            </form>
          ) : (
            <div className="cc-scroll min-h-0 flex-1 overflow-y-auto">
            <PatientListUpload
              standalone
              onClose={onClose}
              onSuccess={() => {
                onCreated();
                onClose();
              }}
            />
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
