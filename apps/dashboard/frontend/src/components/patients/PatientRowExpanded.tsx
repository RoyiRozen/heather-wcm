import { useState, useEffect, useMemo } from 'react';
import type { Patient } from '../../api';
import { useI18n } from '../../lib/i18n';
import { api, getCallHistory, getProtocolTemplates, assignProtocolToPatient } from '../../api';
import DischargeSummaryUpload from '../DischargeSummaryUpload';
import EditPatientModal from './EditPatientModal';
import ProtocolCompletionCard from '../ProtocolCompletionCard';

interface PatientRowExpandedProps {
  patient: Patient;
  onUpdate: () => void;
}

export default function PatientRowExpanded({ patient, onUpdate }: PatientRowExpandedProps) {
  const { t } = useI18n();
  const [showEditModal, setShowEditModal] = useState(false);
  const [detailsPatient, setDetailsPatient] = useState<Patient | null>(null);
  const [caseContext, setCaseContext] = useState<any | null>(null);
  const [medicalSummary, setMedicalSummary] = useState<string>('Loading…');
  const [transcriptCount, setTranscriptCount] = useState<number | null>(null);
  const [callCount, setCallCount] = useState<number | null>(null);
  const [lastCallAt, setLastCallAt] = useState<string | null>(null);
  const [protocolRefreshKey, setProtocolRefreshKey] = useState(0);

  useEffect(() => {
    loadClinicalSummary();
    loadCallSummary();
  }, [patient.id]);

  const loadClinicalSummary = async () => {
    try {
      const details = await api.getPatient(patient.id);
      const p = details?.patient;
      if (p) setDetailsPatient(p);
      const transcripts = details?.transcripts;
      setTranscriptCount(Array.isArray(transcripts) ? transcripts.length : 0);

      const ctxRaw = p?.caseContext;
      if (!ctxRaw) {
        setCaseContext(null);
        setMedicalSummary(buildFictionalHeartFailureSummary(p ?? patient, null));
        return;
      }
      let ctx: any = null;
      try {
        ctx = typeof ctxRaw === 'string' ? JSON.parse(ctxRaw) : ctxRaw;
      } catch {
        ctx = null;
      }
      setCaseContext(ctx);

      const summaryCandidate =
        ctx?.backgroundInfo ||
        ctx?.caseManagerNotes ||
        ctx?.socialContext ||
        ctx?.summary;

      const summaryText = typeof summaryCandidate === 'string' ? summaryCandidate.trim() : '';
      setMedicalSummary(
        summaryText ? summaryText : buildFictionalHeartFailureSummary(p ?? patient, ctx)
      );

    } catch (err) {
      console.warn('Failed to load medical summary:', err);
      setDetailsPatient(null);
      setCaseContext(null);
      setMedicalSummary(buildFictionalHeartFailureSummary(patient, null));
      setTranscriptCount(null);
    }
  };

  const loadCallSummary = async () => {
    try {
      const data = await getCallHistory(patient.id);
      const calls: any[] = Array.isArray((data as any)?.calls) ? (data as any).calls : [];
      setCallCount(calls.length);
      const last = calls[0];
      const lastAt = last?.startedAt || last?.createdAt || last?.timestamp || null;
      setLastCallAt(lastAt ? String(lastAt) : null);
    } catch (err) {
      console.warn('Failed to load call history:', err);
      setCallCount(null);
      setLastCallAt(null);
    }
  };

  const handleViewTranscripts = () => {
    window.location.href = `/patient/${patient.id}?tab=transcripts`;
  };

  const handleViewLogs = () => {
    window.location.href = `/patient/${patient.id}?tab=logs`;
  };

  function tryParseDate(input: unknown): Date | null {
    if (!input) return null;
    if (input instanceof Date && !Number.isNaN(input.getTime())) return input;
    const d = new Date(String(input));
    if (Number.isNaN(d.getTime())) return null;
    return d;
  }

  function computeAgeFromDob(dob: unknown): number | null {
    const d = tryParseDate(dob);
    if (!d) return null;
    const now = new Date();
    let age = now.getFullYear() - d.getFullYear();
    const m = now.getMonth() - d.getMonth();
    if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
    if (age < 0 || age > 120) return null;
    return age;
  }

  function formatAddress(ctx: any): string | null {
    const direct = ctx?.homeAddress || ctx?.address || ctx?.location;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();

    const parts = [
      ctx?.street,
      ctx?.streetAddress,
      ctx?.addressLine1,
      ctx?.addressLine2,
      ctx?.city,
      ctx?.state,
      ctx?.zip,
      ctx?.postalCode,
      ctx?.country,
    ]
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);

    if (parts.length === 0) return null;
    return parts.slice(0, 4).join(', ');
  }

  function hashKey(key: string): number {
    let hash = 0;
    for (let i = 0; i < key.length; i += 1) {
      hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
    }
    return hash;
  }

  function getFictionalName(p: Patient): { firstName: string; lastName: string } {
    const FIRST = [
      'Jordan', 'Avery', 'Riley', 'Cameron', 'Quinn', 'Morgan',
      'Casey', 'Taylor', 'Parker', 'Rowan', 'Sage', 'Emerson',
    ];
    const LAST = [
      'Rivera', 'Nguyen', 'Patel', 'Kim', 'Martinez', 'Thompson',
      'Chen', 'Garcia', 'Johnson', 'Brown', 'Lee', 'Davis',
    ];

    const key = p.id || p.phone || 'unknown';
    const h = hashKey(key);
    const firstName = FIRST[h % FIRST.length];
    const lastName = LAST[(h >>> 8) % LAST.length];
    return { firstName, lastName };
  }

  function buildFictionalHeartFailureSummary(p: Patient, ctx: any): string {
    const key = p.id || p.phone || 'unknown';
    const h = hashKey(key);

    const ageFromProfile =
      typeof (p as any)?.patientProfile?.age === 'number' ? (p as any).patientProfile.age : null;
    const ageFromCtx = typeof ctx?.age === 'number' ? ctx.age : null;
    const ageFromDob = computeAgeFromDob(ctx?.dob);
    const age = ageFromProfile ?? ageFromCtx ?? ageFromDob ?? 67;

    const genderRaw =
      (typeof (p as any)?.patientProfile?.gender === 'string' ? (p as any).patientProfile.gender : null) ??
      (typeof ctx?.gender === 'string' ? ctx.gender : null);
    const gender = genderRaw?.trim() ? genderRaw.trim() : (h % 2 === 0 ? 'Male' : 'Female');

    const summary = [
      `Patient is a ${age} year old ${gender} with a history of heart failure.`,
      'Currently stable on guideline-directed medical therapy.',
      'Regular monitoring of daily weights and symptoms is ongoing.',
    ];

    return summary.join('\n');
  }

  const p = detailsPatient ?? patient;
  const demographics = useMemo(() => {
    const ctx = caseContext;
    const key = p.id || p.phone || 'unknown';
    const h = hashKey(key);

    const age =
      (typeof (p as any)?.patientProfile?.age === 'number' ? (p as any).patientProfile.age : null) ??
      (typeof ctx?.age === 'number' ? ctx.age : null) ??
      computeAgeFromDob(ctx?.dob) ?? (60 + (h % 20));

    const genderRaw =
      (typeof (p as any)?.patientProfile?.gender === 'string' ? (p as any).patientProfile.gender : null) ??
      (typeof ctx?.gender === 'string' ? ctx.gender : null);
    const gender = genderRaw?.trim() ? genderRaw.trim() : (h % 2 === 0 ? 'Male' : 'Female');

    const address = formatAddress(ctx) || 'Address not on file';

    const borough = (() => {
      const addr = address.toLowerCase();
      if (addr.includes('brooklyn')) return 'Brooklyn';
      if (addr.includes('queens')) return 'Queens';
      if (addr.includes('manhattan')) return 'Manhattan';
      if (addr.includes('bronx')) return 'Bronx';
      if (addr.includes('staten island')) return 'Staten Island';
      const boroughs = ['Brooklyn', 'Queens', 'Manhattan', 'The Bronx', 'Staten Island'];
      return boroughs[h % boroughs.length];
    })();

    const insuranceProviderRaw =
      (typeof (p as any)?.patientProfile?.insuranceProvider === 'string'
        ? (p as any).patientProfile.insuranceProvider
        : null) ??
      (typeof ctx?.insuranceProvider === 'string' ? ctx.insuranceProvider : null) ??
      (typeof ctx?.payer === 'string' ? ctx.payer : null) ??
      'Medicare';

    const insuranceStatusRaw =
      (typeof (p as any)?.patientProfile?.insuranceStatus === 'string'
        ? (p as any).patientProfile.insuranceStatus
        : null) ??
      (typeof ctx?.insuranceStatus === 'string' ? ctx.insuranceStatus : null) ??
      'Active';

    const nameObj = (p.firstName || p.lastName)
      ? { firstName: p.firstName || '', lastName: p.lastName || '' }
      : getFictionalName(p);
    const displayName = `${nameObj.firstName} ${nameObj.lastName}`.trim();

    const mrn = ctx?.medicalRecordNumber || 'Not recorded';
    const referringDoctor = ctx?.physicianName || ctx?.referringGroup || 'Not recorded';
    const lastVisitDate = ctx?.dateOfVisit ? `${ctx.dateOfVisit}${ctx.timeOfVisit ? ' ' + ctx.timeOfVisit : ''}` : 'Not recorded';
    const phone = p.phone || 'Not recorded';

    return {
      name: displayName || 'Unknown',
      age,
      gender,
      insuranceProvider: insuranceProviderRaw,
      insuranceStatus: insuranceStatusRaw,
      address,
      borough,
      mrn,
      referringDoctor,
      lastVisitDate,
      phone,
    };
  }, [caseContext, p]);

  return (
    <div className="bg-[var(--bg-elevated)] border-t border-[var(--border)] px-8 py-8">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        {/* Left Column: Demographics and Medical Summary */}
        <div className="space-y-6">
          <div className="bg-white p-6 rounded-xl border border-[var(--border)] shadow-sm">
            <div className="flex items-center justify-between mb-4 border-b pb-2 border-gray-100">
              <h3 className="text-base font-bold text-[var(--mc-ink)] flex items-center gap-2">
                <span className="text-lg">👤</span> Demographics
              </h3>
              <button
                type="button"
                onClick={() => setShowEditModal(true)}
                className="text-xs font-semibold px-2 py-1 rounded bg-gray-100 text-gray-600 hover:bg-gray-200 transition-colors"
              >
                Edit
              </button>
            </div>
            <div className="grid grid-cols-2 gap-x-6 gap-y-4">
              <div>
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Name</p>
                <p className="text-sm font-medium text-[var(--fg)]">{demographics.name}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Medical Record #</p>
                <p className="text-sm font-medium text-[var(--fg)]">{demographics.mrn}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Age / Gender</p>
                <p className="text-sm font-medium text-[var(--fg)]">{demographics.age} years / {demographics.gender}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Phone</p>
                <p className="text-sm font-medium text-[var(--fg)]">{demographics.phone}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Referring Physician</p>
                <p className="text-sm font-medium text-[var(--fg)]">{demographics.referringDoctor}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Last Hospital Visit</p>
                <p className="text-sm font-medium text-[var(--fg)]">{demographics.lastVisitDate}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Insurance</p>
                <div className="flex flex-col">
                  <span className="text-sm font-medium text-[var(--fg)]">{demographics.insuranceProvider}</span>
                  <span className="text-[10px] text-green-600 font-bold uppercase">{demographics.insuranceStatus}</span>
                </div>
              </div>
              <div className="col-span-1">
                <p className="text-[10px] uppercase font-bold text-[var(--fg-muted)] tracking-wider mb-0.5">Address / Borough</p>
                <p className="text-sm font-medium text-[var(--fg)]">{demographics.address} <span className="text-gray-400 font-normal">({demographics.borough})</span></p>
              </div>
            </div>
          </div>

          <div className="bg-white p-6 rounded-xl border border-[var(--border)] shadow-sm">
            <div className="flex items-center justify-between mb-4 border-b pb-2 border-gray-100">
              <h3 className="text-base font-bold text-[var(--mc-ink)] flex items-center gap-2">
                <span className="text-lg">📄</span> Medical Summary
              </h3>
              <button
                type="button"
                onClick={() => (window.location.href = `/patient/${patient.id}`)}
                className="text-xs font-semibold text-[var(--brand-primary)] hover:underline"
              >
                View Full Records
              </button>
            </div>
            <p className="text-sm text-[var(--fg)] whitespace-pre-line leading-relaxed max-h-[300px] overflow-y-auto pr-2 custom-scrollbar">
              {medicalSummary}
            </p>
          </div>
        </div>

        {/* Right Column: Protocol */}
        <div className="space-y-6">
          <div className="bg-white p-6 rounded-xl border border-[var(--border)] shadow-sm">
            <div className="flex items-center justify-between mb-4 border-b pb-2 border-gray-100">
              <h3 className="text-base font-bold text-[var(--mc-ink)] flex items-center gap-2">
                <span className="text-lg">🛤️</span> Protocol
              </h3>
              <div className="flex gap-2">
                <button
                  onClick={handleViewTranscripts}
                  className="text-xs font-semibold px-2 py-1 rounded bg-blue-50 text-blue-600 hover:bg-blue-100 transition-colors"
                >
                  Transcripts ({transcriptCount ?? 0})
                </button>
              </div>
            </div>

            <ProtocolCompletionCard
              key={protocolRefreshKey}
              patientId={patient.id}
              patientStatus={patient.status || 'Not Assigned'}
              onAssignProtocol={async () => {
                try {
                  const templates = await getProtocolTemplates();
                  const symptomFollowup = templates.presets.find(
                    (t) => t.presetKey === 'ctp_symptom_followup'
                  );
                  if (symptomFollowup) {
                    await assignProtocolToPatient(patient.id, {
                      templateId: symptomFollowup.id,
                      executeImmediately: false,
                    });
                    await api.updatePatient(patient.id, { status: symptomFollowup.name.substring(0, 200) });
                    setProtocolRefreshKey(k => k + 1);
                    onUpdate();
                  }
                } catch (err) {
                  console.error('Failed to assign protocol:', err);
                }
              }}
              onProtocolCancelled={onUpdate}
            />


            <div className="mt-6 pt-6 border-t border-gray-100">
              <h4 className="text-sm font-bold text-[var(--fg)] mb-3">Past & Future Conversations</h4>
              <div className="space-y-3">
                {callCount !== null && callCount > 0 && (
                  <div className="flex items-center justify-between text-sm p-3 bg-gray-50 rounded-lg">
                    <span className="text-gray-600">Total past interactions</span>
                    <span className="font-bold text-[var(--fg)]">{callCount}</span>
                  </div>
                )}
                {lastCallAt && (
                  <div className="p-3 bg-blue-50/30 rounded-lg border border-blue-100/50">
                    <p className="text-[10px] uppercase font-bold text-blue-600 tracking-wider mb-1">Last Interaction</p>
                    <p className="text-sm text-blue-900">{new Date(lastCallAt).toLocaleString()}</p>
                  </div>
                )}
                <div className="flex flex-col gap-2">
                  <DischargeSummaryUpload
                    patientId={patient.id}
                    size="sm"
                    onUploaded={() => {
                      onUpdate();
                      loadClinicalSummary();
                    }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {showEditModal && (
        <EditPatientModal
          patient={patient}
          onClose={() => setShowEditModal(false)}
          onSaved={() => {
            setShowEditModal(false);
            onUpdate();
          }}
        />
      )}

    </div>
  );
}
