import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { api, type Patient } from '../../api';
import { features } from '../../config/features';
import { careTeamWarningSigns, deriveDemographics, paperWarningSigns } from '../../lib/command-center/patientData';
import { US_PHONE_HINT, US_PHONE_PLACEHOLDER } from '../../lib/us-phone';

/**
 * Which card opened the window (Nov 6, 2026): each shows only that card's fields,
 * titled "Edit <card>". 'all' (the default) is every field, for the places that
 * are not a single card.
 */
export type EditPatientView = 'all' | 'demographics' | 'discharge';

const VIEW_TITLE: Record<EditPatientView, string> = {
  all: 'Edit Patient',
  demographics: 'Edit Demographics',
  discharge: 'Edit Discharge Document',
};

/** The window's sections each view shows. */
const VIEW_SECTIONS: Record<EditPatientView, ReadonlySet<string>> = {
  all: new Set(['basic', 'demo', 'discharge', 'medical', 'contact', 'targets', 'insurance', 'address']),
  demographics: new Set(['basic', 'demo', 'discharge', 'medical', 'insurance', 'address']),
  discharge: new Set(['discharge']),
};

interface EditPatientModalProps {
  patient: Patient;
  onClose: () => void;
  onSaved: (patient: Patient) => void;
  view?: EditPatientView;
  /** ED patients never show insurance (insurance is not part of the ED program). */
  isEdPatient?: boolean;
}

/**
 * Normalize a stored DOB string to the YYYY-MM-DD value an <input type="date">
 * expects. Returns '' if it can't be parsed (so the field shows empty rather
 * than an invalid value). Already-ISO dates pass through unchanged.
 */
function toDateInputValue(dob: string): string {
  const trimmed = dob.trim();
  if (!trimmed) return '';
  // Already YYYY-MM-DD (optionally with a time component) — take the date part.
  const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return '';
  // Use local date parts to avoid an off-by-one from UTC conversion.
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// Helper to compute age from date of birth
function computeAgeFromDob(dob: unknown): number | null {
  if (!dob) return null;
  const d = new Date(String(dob));
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
  if (age < 0 || age > 120) return null;
  return age;
}

// Helper to generate a deterministic hash for fallback values
function hashKey(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export default function EditPatientModal({ patient, onClose, onSaved, view = 'all', isEdPatient = false }: EditPatientModalProps) {
  const show = (section: string) =>
    VIEW_SECTIONS[view].has(section) && !(section === 'insurance' && isEdPatient);
  // The Demographics card shows the diagnosis, not the follow-up or return precautions.
  const dischargeFull = view !== 'demographics';
  const parsedContext = useMemo(() => {
    if (!patient.caseContext) return {};
    try {
      return typeof patient.caseContext === 'string' ? JSON.parse(patient.caseContext) : patient.caseContext;
    } catch {
      return {};
    }
  }, [patient.caseContext]);

  // Compute current demographic values (matching PatientRowExpanded logic)
  const currentDemographics = useMemo(() => {
    const ctx = parsedContext;
    const key = patient.id || patient.phone || 'unknown';
    const h = hashKey(key);
    const allowSyntheticDefaults = features.editPatientSyntheticDefaults;

    // Age calculation
    const ageFromProfile = typeof (patient as any)?.patientProfile?.age === 'number' ? (patient as any).patientProfile.age : null;
    const ageFromCtx = typeof ctx?.age === 'number' ? ctx.age : null;
    const ageFromDob = computeAgeFromDob(ctx?.dob);
    const age =
      ageFromProfile ??
      ageFromCtx ??
      ageFromDob ??
      (allowSyntheticDefaults ? 60 + (h % 20) : null);

    // Gender
    const genderRaw = (typeof (patient as any)?.patientProfile?.gender === 'string' ? (patient as any).patientProfile.gender : null) ??
      (typeof ctx?.gender === 'string' ? ctx.gender : null);
    const gender = genderRaw?.trim()
      ? genderRaw.trim()
      : allowSyntheticDefaults
        ? h % 2 === 0 ? 'Male' : 'Female'
        : '';

    // Address
    const direct = ctx?.homeAddress || ctx?.address || ctx?.location;
    let address = '';
    if (typeof direct === 'string' && direct.trim()) {
      address = direct.trim();
    } else {
      const parts = [ctx?.street, ctx?.streetAddress, ctx?.addressLine1, ctx?.addressLine2, ctx?.city, ctx?.state, ctx?.zip, ctx?.postalCode, ctx?.country]
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean);
      address = parts.length > 0 ? parts.slice(0, 4).join(', ') : '';
    }

    // Borough
    const addr = address.toLowerCase();
    let borough = '';
    if (addr.includes('brooklyn')) borough = 'Brooklyn';
    else if (addr.includes('queens')) borough = 'Queens';
    else if (addr.includes('manhattan')) borough = 'Manhattan';
    else if (addr.includes('bronx')) borough = 'Bronx';
    else if (addr.includes('staten island')) borough = 'Staten Island';
    else if (allowSyntheticDefaults) {
      const boroughs = ['Brooklyn', 'Queens', 'Manhattan', 'The Bronx', 'Staten Island'];
      borough = boroughs[h % boroughs.length];
    }

    // Insurance
    const insuranceProvider = (typeof (patient as any)?.patientProfile?.insuranceProvider === 'string' ? (patient as any).patientProfile.insuranceProvider : null) ??
      (typeof ctx?.insuranceProvider === 'string' ? ctx.insuranceProvider : null) ??
      (typeof ctx?.payer === 'string' ? ctx.payer : null) ??
      (allowSyntheticDefaults ? 'Medicare' : '');
    const insuranceStatus = (typeof (patient as any)?.patientProfile?.insuranceStatus === 'string' ? (patient as any).patientProfile.insuranceStatus : null) ??
      (typeof ctx?.insuranceStatus === 'string' ? ctx.insuranceStatus : null) ??
      (allowSyntheticDefaults ? 'Active' : '');

    // Date of birth — stored in caseContext (the same key identity verification
    // reads via extractDateOfBirthFromCaseContext). Accept the common aliases.
    const dobRaw = ctx?.dob ?? ctx?.dateOfBirth ?? ctx?.date_of_birth ?? ctx?.birthdate ?? ctx?.birth_date;
    const dob = typeof dobRaw === 'string' ? toDateInputValue(dobRaw) : '';

    // Other fields
    const mrn = ctx?.medicalRecordNumber || '';
    const referringDoctor = ctx?.physicianName || ctx?.referringGroup || '';
    const lastVisitDate = ctx?.dateOfVisit ? `${ctx.dateOfVisit}${ctx.timeOfVisit ? ' ' + ctx.timeOfVisit : ''}` : '';

    return { age, gender, dob, address, borough, insuranceProvider, insuranceStatus, mrn, referringDoctor, lastVisitDate };
  }, [parsedContext, patient]);

  // Form state - initialized from patient/context matching what Demographics shows
  const [firstName, setFirstName] = useState(patient.firstName || '');
  const [lastName, setLastName] = useState(patient.lastName || '');
  const [phone, setPhone] = useState(patient.phone || '');
  const [email, setEmail] = useState(patient.email || '');
  const [mrn, setMrn] = useState(currentDemographics.mrn);
  const [age, setAge] = useState(currentDemographics.age != null ? String(currentDemographics.age) : '');
  const [dob, setDob] = useState(currentDemographics.dob);
  const [gender, setGender] = useState(currentDemographics.gender);
  const [referringDoctor, setReferringDoctor] = useState(currentDemographics.referringDoctor);
  const [lastVisitDate, setLastVisitDate] = useState(currentDemographics.lastVisitDate);
  const [insuranceProvider, setInsuranceProvider] = useState(currentDemographics.insuranceProvider);
  const [insuranceStatus, setInsuranceStatus] = useState(currentDemographics.insuranceStatus);
  const [coverage, setCoverage] = useState(patient.payer || '');
  const [address, setAddress] = useState(currentDemographics.address);
  const [borough, setBorough] = useState(currentDemographics.borough);
  // Diagnosis and follow-up (Nov 6, 2026): prefilled with what the profile
  // shows; a changed value is saved as a care-team edit that Heather uses.
  const shownClinical = useMemo(() => deriveDemographics(patient), [patient]);
  const initialDiagnosis = shownClinical.diagnosis ?? '';
  const initialFollowUp = shownClinical.nextFollowUp ?? '';
  const [diagnosisDraft, setDiagnosisDraft] = useState(initialDiagnosis);
  const [followUpDraft, setFollowUpDraft] = useState(initialFollowUp);
  const initialWarningSigns = useMemo(
    () => (careTeamWarningSigns(parsedContext ?? {}) ?? paperWarningSigns(parsedContext ?? {})).join('\n'),
    [parsedContext]
  );
  const [warningSignsDraft, setWarningSignsDraft] = useState(initialWarningSigns);
  const [preferredCallTime, setPreferredCallTime] = useState<string>(
    parsedContext?.contactTiming?.preferredCallTime || ''
  );

  // Fluid / sodium targets (0072) and the explicit "no restriction" flag (0075).
  // These were enrollment-only: not in this modal and not in the PATCH allow-list,
  // so a field missed at enrollment was permanent and Heather kept telling the
  // patient she did not have their target.
  const hfProfile = patient.patientProfile ?? {};
  const [fluidTargetMl, setFluidTargetMl] = useState(
    hfProfile.fluidTargetMl != null ? String(hfProfile.fluidTargetMl) : ''
  );
  const [sodiumTargetMg, setSodiumTargetMg] = useState(
    hfProfile.sodiumTargetMg != null ? String(hfProfile.sodiumTargetMg) : ''
  );
  const [fluidRestrictionWaived, setFluidRestrictionWaived] = useState(
    hfProfile.fluidRestrictionWaived === true
  );

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Normalize a phone string for the patient record. Bare US numbers get +1. */
  const normalizePhone = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const digits = trimmed.replace(/\D/g, '');
    if (/^[2-9][0-9]{2}[2-9][0-9]{6}$/.test(digits)) return `+1${digits}`;
    if (/^1[2-9][0-9]{2}[2-9][0-9]{6}$/.test(digits)) return `+${digits}`;
    return trimmed.startsWith('+') ? `+${digits}` : digits;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const normalizedPhone = normalizePhone(phone);
      const trimmedDob = dob.trim();
      // Keep age consistent with DOB: when a DOB is set, age is derived from it
      // (DOB is the source of truth identity verification reads). Otherwise fall
      // back to the manually-entered age.
      const ageFromDob = trimmedDob ? computeAgeFromDob(trimmedDob) : null;
      const resolvedAge = ageFromDob ?? (age ? parseInt(age, 10) : undefined);

      // Build updated caseContext with new demographic fields. dob is written to
      // the same key extractDateOfBirthFromCaseContext reads for identity verification.
      // A changed diagnosis or follow-up becomes a care-team edit; the diagnosis is
      // also written to the field the rest of the product reads.
      const priorEdits =
        parsedContext?.careTeamEdits && typeof parsedContext.careTeamEdits === 'object'
          ? (parsedContext.careTeamEdits as Record<string, unknown>)
          : {};
      const careTeamEdits: Record<string, unknown> = { ...priorEdits };
      const diagnosisChanged = diagnosisDraft.trim() !== initialDiagnosis.trim();
      const followUpChanged = followUpDraft.trim() !== initialFollowUp.trim();
      if (diagnosisChanged) careTeamEdits.diagnosis = diagnosisDraft.trim() || undefined;
      if (followUpChanged) careTeamEdits.followUp = followUpDraft.trim() || undefined;
      if (warningSignsDraft.trim() !== initialWarningSigns.trim()) {
        const signs = warningSignsDraft
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        careTeamEdits.warningSigns = signs.length > 0 ? signs : undefined;
      }
      const updatedContext = {
        ...parsedContext,
        ...(diagnosisChanged && diagnosisDraft.trim() ? { diagnosis: diagnosisDraft.trim() } : {}),
        careTeamEdits: Object.values(careTeamEdits).some(Boolean) ? careTeamEdits : undefined,
        medicalRecordNumber: mrn.trim() || undefined,
        dob: trimmedDob || undefined,
        age: resolvedAge,
        gender: gender.trim() || undefined,
        physicianName: referringDoctor.trim() || undefined,
        dateOfVisit: lastVisitDate.trim() || undefined,
        insuranceProvider: insuranceProvider.trim() || undefined,
        insuranceStatus: insuranceStatus.trim() || undefined,
        homeAddress: address.trim() || undefined,
        borough: borough.trim() || undefined,
        // Contact-timing: patient-requested call time, merged so any other
        // contactTiming fields (e.g. saved by Heather) are preserved.
        contactTiming: {
          ...(parsedContext?.contactTiming ?? {}),
          preferredCallTime: preferredCallTime.trim() || undefined,
        },
      };

      const updatePayload: Record<string, unknown> = {
        firstName: firstName.trim() || undefined,
        lastName: lastName.trim() || undefined,
        phone: normalizedPhone || undefined,
        caseContext: JSON.stringify(updatedContext),
        // Empty string clears the target back to "not recorded"; the API maps
        // '' to null. Sent unconditionally so a target can also be removed.
        payer: coverage || null,
        fluidTargetMl: fluidTargetMl.trim() === '' ? null : fluidTargetMl.trim(),
        sodiumTargetMg: sodiumTargetMg.trim() === '' ? null : sodiumTargetMg.trim(),
        fluidRestrictionWaived,
      };

      // Only send `email` when it actually changed. The backend re-validates any
      // email it receives and 400s the WHOLE request on a malformed value — so
      // re-sending an untouched (possibly already-malformed) email would block an
      // unrelated edit like a phone change. Sending it only on change means
      // editing the phone never trips email validation.
      const normalizedEmail = email.trim() || null;
      const originalEmail = patient.email ?? null;
      if (normalizedEmail !== originalEmail) {
        updatePayload.email = normalizedEmail;
      }

      const { patient: updated } = await api.updatePatient(patient.id, updatePayload);
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update patient');
    } finally {
      setLoading(false);
    }
  };

  // MedComm modal system — the same chrome every patient dialog uses: slate
  // backdrop + blur, 20px panel, title + X header, scrolling body, right-aligned
  // ghost → primary footer. Fields: 13/600 label, 40px input, 10px radius.
  const inputClass = "h-10 w-full rounded-[10px] border border-[var(--cc-line-strong)] bg-white px-3 text-sm text-[var(--cc-ink)] disabled:bg-gray-50 disabled:text-[var(--cc-ink-soft)]";
  const labelClass = "mb-1.5 block text-[13px] font-semibold text-[var(--cc-slate)]";
  const helpClass = "mt-1.5 text-[13px] leading-snug text-[var(--cc-ink-soft)]";
  const sectionClass = "rounded-[14px] border border-[var(--cc-line)] bg-gray-50/70 p-5";
  const sectionTitleClass = "cc-eyebrow mb-4";

  const modal = (
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-patient-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <h2 id="edit-patient-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">{VIEW_TITLE[view]}</h2>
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
          <div className="cc-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
          {/* Section: Basic Info */}
          {show('basic') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Basic Information</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Name</label>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={firstName}
                    onChange={(e) => setFirstName(e.target.value)}
                    className={inputClass}
                    placeholder="First Name"
                  />
                  <input
                    type="text"
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    className={inputClass}
                    placeholder="Last Name"
                  />
                </div>
              </div>
              <div>
                <label className={labelClass}>Medical Record #</label>
                <input
                  type="text"
                  value={mrn}
                  onChange={(e) => setMrn(e.target.value)}
                  className={inputClass}
                  placeholder="Enter MRN"
                />
              </div>
            </div>
          </div>
          )}

          {/* Section: Demographics */}
          {show('demo') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Demographics</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Date of Birth</label>
                <input
                  type="date"
                  value={dob}
                  onChange={(e) => setDob(e.target.value)}
                  className={inputClass}
                  max={new Date().toISOString().slice(0, 10)}
                />
              </div>
              <div>
                <label className={labelClass}>Age{dob ? ' (from DOB)' : ''}</label>
                <input
                  type="number"
                  value={dob ? String(computeAgeFromDob(dob) ?? '') : age}
                  onChange={(e) => setAge(e.target.value)}
                  className={inputClass}
                  placeholder="Age in years"
                  min="0"
                  max="150"
                  disabled={!!dob}
                  title={dob ? 'Age is derived from Date of Birth' : undefined}
                />
              </div>
              <div>
                <label className={labelClass}>Gender</label>
                <select
                  value={gender}
                  onChange={(e) => setGender(e.target.value)}
                  className={inputClass}
                >
                  <option value="">Not recorded</option>
                  <option value="Male">Male</option>
                  <option value="Female">Female</option>
                  <option value="Other">Other</option>
                  <option value="Prefer not to say">Prefer not to say</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Phone</label>
                <input
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className={inputClass}
                  placeholder={US_PHONE_PLACEHOLDER}
                />
                <p className="mt-1 text-[12px] text-[var(--cc-ink-soft)]">{US_PHONE_HINT}</p>
              </div>
              <div>
                <label className={labelClass}>Email</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={inputClass}
                  placeholder="patient@example.com"
                />
              </div>
            </div>
          </div>
          )}

          {/* Section: Diagnosis and follow-up (Nov 6, 2026) */}
          {show('discharge') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>{dischargeFull ? 'Diagnosis, Follow-up and Return Precautions' : 'Diagnosis'}</h3>
            <p className="mb-3 text-[13px] text-[var(--cc-ink-soft)]">
              What you set here replaces what was read from the discharge papers, on the profile and on Heather's calls and texts.
            </p>
            <div className="grid grid-cols-1 gap-4">
              <div>
                <label className={labelClass}>Diagnosis</label>
                <input
                  type="text"
                  value={diagnosisDraft}
                  onChange={(e) => setDiagnosisDraft(e.target.value)}
                  className={inputClass}
                  placeholder="e.g. Cellulitis of the left leg"
                  maxLength={500}
                />
              </div>
              {dischargeFull && (
              <>
              <div>
                <label className={labelClass}>Follow-up</label>
                <textarea
                  value={followUpDraft}
                  onChange={(e) => setFollowUpDraft(e.target.value)}
                  className={`${inputClass} h-20 py-2`}
                  placeholder="e.g. Primary care doctor within 2 days, Dr. Lee, 212-555-0100"
                  maxLength={500}
                />
              </div>
              <div>
                <label className={labelClass}>Return precautions (one per line)</label>
                <textarea
                  value={warningSignsDraft}
                  onChange={(e) => setWarningSignsDraft(e.target.value)}
                  className={`${inputClass} h-28 py-2`}
                  placeholder={'e.g. Fever over 100.4\nPain that gets worse or spreads'}
                />
              </div>
              </>
              )}
            </div>
          </div>
          )}

          {/* Section: Medical Info */}
          {show('medical') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Medical Information</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Referring Physician</label>
                <input
                  type="text"
                  value={referringDoctor}
                  onChange={(e) => setReferringDoctor(e.target.value)}
                  className={inputClass}
                  placeholder="Physician name"
                />
              </div>
              <div>
                <label className={labelClass}>Last Hospital Visit</label>
                <input
                  type="text"
                  value={lastVisitDate}
                  onChange={(e) => setLastVisitDate(e.target.value)}
                  className={inputClass}
                  placeholder="Date of last visit"
                />
              </div>
            </div>
          </div>
          )}

          {/* Section: Contact Preferences */}
          {show('contact') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Contact Preferences</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Preferred call time</label>
                <input
                  type="time"
                  value={preferredCallTime}
                  onChange={(e) => setPreferredCallTime(e.target.value)}
                  className={inputClass}
                />
                <p className={helpClass}>
                  When the patient prefers to be called. Overrides the best-time benchmark for scheduled calls.
                </p>
              </div>
            </div>
          </div>
          )}

          {/* Section: Care Plan Targets (0072 / 0075) */}
          {show('targets') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Care Plan Targets</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Daily fluid target (ml)</label>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={fluidTargetMl}
                  onChange={(e) => setFluidTargetMl(e.target.value)}
                  className={inputClass}
                  placeholder="e.g. 2000"
                  disabled={fluidRestrictionWaived}
                />
                <p className={helpClass}>
                  {fluidTargetMl && Number.parseInt(fluidTargetMl, 10) > 0
                    ? `Heather says this as about ${
                        Math.round((Number.parseInt(fluidTargetMl, 10) / 240) * 2) / 2
                      } cups a day.`
                    : 'Without this, Heather tells the patient she does not have their target.'}
                </p>
              </div>
              <div>
                <label className={labelClass}>Daily sodium target (mg)</label>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={sodiumTargetMg}
                  onChange={(e) => setSodiumTargetMg(e.target.value)}
                  className={inputClass}
                  placeholder="e.g. 2000"
                />
              </div>
              <div className="md:col-span-2">
                <label className="flex items-start gap-2.5 text-[13px] leading-snug text-[var(--cc-ink-soft)]">
                  <input
                    type="checkbox"
                    checked={fluidRestrictionWaived}
                    onChange={(e) => {
                      setFluidRestrictionWaived(e.target.checked);
                      if (e.target.checked) setFluidTargetMl('');
                    }}
                    className="mt-0.5 h-4 w-4 shrink-0"
                  />
                  <span>
                    No fluid restriction prescribed for this patient. Tick only when the physician
                    reviewed fluids and deliberately did not restrict them. This is different from
                    the target simply not being recorded yet, and it stops high intake being flagged.
                  </span>
                </label>
              </div>
            </div>
          </div>
          )}

          {/* Section: Insurance */}
          {show('insurance') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Insurance</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Insurance Provider</label>
                <input
                  type="text"
                  value={insuranceProvider}
                  onChange={(e) => setInsuranceProvider(e.target.value)}
                  className={inputClass}
                  placeholder="Medicare, Medicaid, etc."
                />
              </div>
              <div>
                <label className={labelClass}>Insurance Status</label>
                <select
                  value={insuranceStatus}
                  onChange={(e) => setInsuranceStatus(e.target.value)}
                  className={inputClass}
                >
                  <option value="">Not recorded</option>
                  <option value="Active">Active</option>
                  <option value="Inactive">Inactive</option>
                  <option value="Pending">Pending</option>
                  <option value="Expired">Expired</option>
                </select>
              </div>
              <div className="md:col-span-2">
                <label className={labelClass}>Coverage</label>
                <select
                  value={coverage}
                  onChange={(e) => setCoverage(e.target.value)}
                  className={inputClass}
                >
                  <option value="">Not recorded</option>
                  <option value="commercial">Commercial</option>
                  <option value="Medicare">Medicare</option>
                  <option value="Medicaid">Medicaid</option>
                  <option value="uninsured">Uninsured</option>
                </select>
              </div>
            </div>
          </div>
          )}

          {/* Section: Address */}
          {show('address') && (
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Address</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Address</label>
                <input
                  type="text"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  className={inputClass}
                  placeholder="Street address"
                />
              </div>
              <div>
                <label className={labelClass}>Borough</label>
                <select
                  value={borough}
                  onChange={(e) => setBorough(e.target.value)}
                  className={inputClass}
                >
                  <option value="">Not recorded</option>
                  <option value="Brooklyn">Brooklyn</option>
                  <option value="Queens">Queens</option>
                  <option value="Manhattan">Manhattan</option>
                  <option value="The Bronx">The Bronx</option>
                  <option value="Staten Island">Staten Island</option>
                </select>
              </div>
            </div>
          </div>
          )}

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
              {loading ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
