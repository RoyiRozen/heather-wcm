/**
 * Labs Page (demo)
 * Shows incoming lab results split into New vs Requires follow up.
 * Reuses existing patient interaction modals (Message/Call/Schedule).
 */

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type Patient } from '../api';
import { useI18n } from '../lib/i18n';
import InitiateCallModal from '../components/InitiateCallModal';
import SendMessageModal from '../components/SendMessageModal';
import ScheduleEngagementModal from '../components/patients/ScheduleEngagementModal';

type LabFlag = 'normal' | 'borderline' | 'abnormal';

type LabItem = {
  id: string;
  patientId: string;
  receivedAt: string; // ISO
  testName: string;
  resultSummary: string;
  abnormalFlag: LabFlag;
  reviewed: boolean;
  followUpRequired: boolean;
};

function hashKey(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function formatPatientName(patient: Patient): string {
  const first = (patient.firstName || '').trim();
  const last = (patient.lastName || '').trim();
  const name = `${first} ${last}`.trim();
  return name || patient.phone || 'Patient';
}

function badgeClasses(variant: 'new' | 'followup' | LabFlag) {
  switch (variant) {
    case 'new':
      return 'bg-blue-50 text-blue-800 border border-blue-200';
    case 'followup':
      return 'bg-amber-50 text-amber-900 border border-amber-200';
    case 'abnormal':
      return 'bg-red-50 text-red-800 border border-red-200';
    case 'borderline':
      return 'bg-yellow-50 text-yellow-800 border border-yellow-200';
    case 'normal':
    default:
      return 'bg-green-50 text-green-800 border border-green-200';
  }
}

function generateDemoLabItems(patients: Patient[]): LabItem[] {
  const tests = [
    { name: 'BMP (Creatinine)', normal: 'Cr 1.0 mg/dL', borderline: 'Cr 1.4 mg/dL', abnormal: 'Cr 1.9 mg/dL' },
    { name: 'BMP (Potassium)', normal: 'K 4.1 mmol/L', borderline: 'K 5.2 mmol/L', abnormal: 'K 6.0 mmol/L' },
    { name: 'BNP', normal: 'BNP 90 pg/mL', borderline: 'BNP 280 pg/mL', abnormal: 'BNP 900 pg/mL' },
    { name: 'A1c', normal: 'A1c 6.3%', borderline: 'A1c 7.2%', abnormal: 'A1c 9.4%' },
    { name: 'CBC (Hgb)', normal: 'Hgb 13.7 g/dL', borderline: 'Hgb 11.2 g/dL', abnormal: 'Hgb 9.1 g/dL' },
  ] as const;

  const now = Date.now();
  const take = patients.slice(0, Math.min(patients.length, 12));

  return take.map((p, idx) => {
    const key = p.id || p.phone || String(idx);
    const h = hashKey(key);
    const test = tests[h % tests.length];

    // Receive time within last 5 days
    const daysAgo = (h % 5);
    const hoursAgo = ((h >>> 3) % 24);
    const receivedAt = new Date(now - (daysAgo * 24 + hoursAgo) * 60 * 60 * 1000).toISOString();

    // Demo state rules (deterministic)
    const reviewed = (h % 3) === 0; // ~1/3 reviewed
    const followUpRequired = (h % 4) === 0 || (!reviewed && (h % 7) === 0); // some need follow-up

    const flagSeed = h % 10;
    const abnormalFlag: LabFlag = flagSeed >= 8 ? 'abnormal' : flagSeed >= 5 ? 'borderline' : 'normal';
    const resultSummary =
      abnormalFlag === 'abnormal'
        ? test.abnormal
        : abnormalFlag === 'borderline'
          ? test.borderline
          : test.normal;

    return {
      id: `lab_${key}_${h.toString(16)}`,
      patientId: p.id,
      receivedAt,
      testName: test.name,
      resultSummary,
      abnormalFlag,
      reviewed,
      followUpRequired,
    };
  });
}

export default function LabsPage() {
  const { t } = useI18n();
  const [patients, setPatients] = useState<Patient[]>([]);
  const [labItems, setLabItems] = useState<LabItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activePatientForCall, setActivePatientForCall] = useState<Patient | null>(null);
  const [activePatientForMessage, setActivePatientForMessage] = useState<Patient | null>(null);
  const [activePatientForSchedule, setActivePatientForSchedule] = useState<Patient | null>(null);

  useEffect(() => {
    const run = async () => {
      try {
        setLoading(true);
        setError(null);
        const data = await api.getPatients();
        setPatients(data);
        setLabItems(generateDemoLabItems(data));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load patients/labs');
      } finally {
        setLoading(false);
      }
    };
    run();
  }, []);

  const patientById = useMemo(() => {
    const map = new Map<string, Patient>();
    for (const p of patients) map.set(p.id, p);
    return map;
  }, [patients]);

  const newItems = useMemo(
    () => labItems.filter((i) => !i.reviewed).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)),
    [labItems]
  );
  const followUpItems = useMemo(
    () => labItems.filter((i) => i.followUpRequired).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)),
    [labItems]
  );

  const toggleReviewed = (id: string) => {
    setLabItems((prev) => prev.map((i) => (i.id === id ? { ...i, reviewed: !i.reviewed } : i)));
  };
  const toggleFollowUpRequired = (id: string) => {
    setLabItems((prev) => prev.map((i) => (i.id === id ? { ...i, followUpRequired: !i.followUpRequired } : i)));
  };

  const renderRow = (item: LabItem) => {
    const patient = patientById.get(item.patientId);
    if (!patient) return null;

    const receivedLabel = new Date(item.receivedAt).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });

    return (
      <div
        key={item.id}
        className="card p-4 flex flex-col md:flex-row md:items-center gap-3 md:gap-4"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="font-semibold text-[var(--fg)] truncate">
              {formatPatientName(patient)}
            </div>
            <span className="text-xs text-[var(--fg-muted)]">({patient.phone})</span>
            {!item.reviewed && (
              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs ${badgeClasses('new')}`}>
                New
              </span>
            )}
            {item.followUpRequired && (
              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs ${badgeClasses('followup')}`}>
                Follow up
              </span>
            )}
            <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs ${badgeClasses(item.abnormalFlag)}`}>
              {item.abnormalFlag}
            </span>
          </div>

          <div className="mt-2 grid grid-cols-1 md:grid-cols-3 gap-2">
            <div className="min-w-0">
              <div className="text-xs text-[var(--fg-muted)]">Test</div>
              <div className="text-sm text-[var(--fg)] truncate">{item.testName}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-[var(--fg-muted)]">Result</div>
              <div className="text-sm text-[var(--fg)] truncate">{item.resultSummary}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-[var(--fg-muted)]">Received</div>
              <div className="text-sm text-[var(--fg)] truncate">{receivedLabel}</div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => toggleReviewed(item.id)}
              className="px-3 py-2 text-sm font-medium border border-[var(--border)] rounded-lg hover:bg-gray-50 transition-colors"
              title="Demo toggle (local only)"
            >
              {item.reviewed ? 'Mark unreviewed' : 'Mark reviewed'}
            </button>
            <button
              type="button"
              onClick={() => toggleFollowUpRequired(item.id)}
              className="px-3 py-2 text-sm font-medium border border-[var(--border)] rounded-lg hover:bg-gray-50 transition-colors"
              title="Demo toggle (local only)"
            >
              {item.followUpRequired ? 'Clear follow-up' : 'Require follow-up'}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 shrink-0">
          <button
            onClick={() => setActivePatientForMessage(patient)}
            className="inline-flex items-center px-3 py-2 text-sm font-medium text-white bg-[#BBBAD9] rounded-lg hover:bg-[#a6a5c4] transition-colors shadow-sm"
            title="Start automated message"
            type="button"
          >
            Message
          </button>
          <button
            onClick={() => setActivePatientForCall(patient)}
            className="inline-flex items-center px-3 py-2 text-sm font-medium text-white bg-[#A7CFF2] rounded-lg hover:bg-[#93bfd9] transition-colors shadow-sm"
            title="Start automated call"
            type="button"
          >
            Call
          </button>
          <button
            onClick={() => setActivePatientForSchedule(patient)}
            className="inline-flex items-center px-3 py-2 text-sm font-medium text-white bg-[var(--brand-accent)] rounded-lg hover:opacity-90 transition-opacity shadow-sm"
            title="Schedule engagement"
            type="button"
          >
            Schedule
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen">
      <div className="max-w-7xl mx-auto px-6 py-8">
        <div className="mb-6">
          <h2 className="text-2xl font-semibold text-[var(--mc-ink)] mb-1">{t('nav.labs')}</h2>
          <p className="text-sm text-[var(--fg-muted)]">Incoming lab results requiring review and follow-up.</p>
        </div>

        {error && (
          <div className="bg-[var(--mc-rose)]/10 border border-[var(--mc-rose)]/30 text-[#c45f56] px-4 py-3 rounded-lg mb-6">
            ⚠️ {error}
          </div>
        )}

        {loading ? (
          <div className="card p-12 flex flex-col items-center justify-center">
            <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-[var(--brand-primary)] mb-4"></div>
            <p className="text-[var(--fg-muted)]">{t('common.loading')}</p>
          </div>
        ) : (
          <div className="space-y-6">
            <section className="space-y-3">
              <div className="flex items-baseline justify-between">
                <h3 className="text-lg font-semibold text-[var(--fg)]">New</h3>
                <div className="text-sm text-[var(--fg-muted)]">{newItems.length} item(s)</div>
              </div>
              {newItems.length === 0 ? (
                <div className="card p-6 text-sm text-[var(--fg-muted)]">{t('common.noData')}</div>
              ) : (
                <div className="space-y-3">{newItems.map(renderRow)}</div>
              )}
            </section>

            <section className="space-y-3">
              <div className="flex items-baseline justify-between">
                <h3 className="text-lg font-semibold text-[var(--fg)]">Requires follow up</h3>
                <div className="text-sm text-[var(--fg-muted)]">{followUpItems.length} item(s)</div>
              </div>
              {followUpItems.length === 0 ? (
                <div className="card p-6 text-sm text-[var(--fg-muted)]">{t('common.noData')}</div>
              ) : (
                <div className="space-y-3">{followUpItems.map(renderRow)}</div>
              )}
            </section>
          </div>
        )}
      </div>

      {activePatientForCall &&
        createPortal(
          <InitiateCallModal
            patient={activePatientForCall}
            onClose={() => setActivePatientForCall(null)}
            onInitiate={() => {
              setActivePatientForCall(null);
            }}
          />,
          document.body
        )}

      {activePatientForMessage &&
        createPortal(
          <SendMessageModal
            patient={activePatientForMessage}
            onClose={() => setActivePatientForMessage(null)}
            onSend={() => {
              setActivePatientForMessage(null);
            }}
          />,
          document.body
        )}

      {activePatientForSchedule &&
        createPortal(
          <ScheduleEngagementModal
            patient={activePatientForSchedule}
            onClose={() => setActivePatientForSchedule(null)}
            onScheduled={() => {
              setActivePatientForSchedule(null);
            }}
          />,
          document.body
        )}
    </div>
  );
}


