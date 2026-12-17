import { useState, useEffect } from 'react';
import { X } from 'lucide-react';
import '../lib/command-center/tokens.css';
import { api, type Patient, type PatientProfile } from '../api';
import { useI18n } from '../lib/i18n';

interface PatientSummaryModalProps {
  patient: Patient;
  onClose: () => void;
  onUpdate: () => void;
}

export default function PatientSummaryModal({ patient, onClose, onUpdate }: PatientSummaryModalProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<'profile' | 'summary' | 'context'>('profile');

  // Profile state
  const [firstName, setFirstName] = useState(patient.firstName || '');
  const [lastName, setLastName] = useState(patient.lastName || '');

  // Context state (parsed from caseContext or patientProfile)
  const [contextData, setContextData] = useState<PatientProfile>({});
  const [rawContext, setRawContext] = useState('');

  useEffect(() => {
    if (patient.patientProfile) {
      setContextData(patient.patientProfile);
      setRawContext(JSON.stringify(patient.patientProfile, null, 2));
    } else if (patient.caseContext) {
      // caseContext may already be a parsed object or a JSON string.
      if (typeof patient.caseContext === 'string') {
        try {
          const parsed = JSON.parse(patient.caseContext);
          setContextData(parsed);
          setRawContext(JSON.stringify(parsed, null, 2));
        } catch (e) {
          console.error('Failed to parse case context', e);
          setRawContext(patient.caseContext);
        }
      } else {
        setContextData(patient.caseContext as PatientProfile);
        setRawContext(JSON.stringify(patient.caseContext, null, 2));
      }
    }
  }, [patient]);

  const handleSaveProfile = async () => {
    setLoading(true);
    try {
      await api.updatePatientProfile(patient.id, firstName, lastName);
      onUpdate();
      // Don't close, maybe just show success? or switch tabs?
    } catch (e) {
      alert('Failed to update profile');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveContext = async () => {
    setLoading(true);
    try {
      // Validate JSON if editing raw
      try {
        JSON.parse(rawContext);
      } catch (e) {
        alert('Invalid JSON format');
        setLoading(false);
        return;
      }

      await api.uploadPatientCase(patient.id, rawContext);
      onUpdate();
      onClose();
    } catch (e) {
      alert('Failed to update context');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="cc-portal fixed inset-0 flex items-center justify-center z-50 p-4"
      style={{ background: 'rgba(31,43,55,.45)', backdropFilter: 'blur(3px)' }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Patient Summary"
        className="bg-white rounded-[18px] max-w-2xl w-full max-h-[85vh] flex flex-col overflow-hidden"
        style={{ boxShadow: 'var(--cc-shadow-lg)' }}
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-5 border-b border-gray-200 flex justify-between items-start gap-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-gray-900">Patient Summary</h2>
            <p className="mt-0.5 text-sm text-gray-600">Review and edit patient information</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-gray-200 text-gray-600 transition-colors hover:bg-gray-50 hover:text-gray-900"
          >
            <X size={18} aria-hidden />
          </button>
        </div>

        {/* Tabs */}
        <div role="tablist" className="flex gap-1 border-b border-gray-200 px-6">
          <button
            onClick={() => setActiveTab('profile')}
            type="button"
            role="tab"
            className={`-mb-px min-h-[44px] px-3 font-semibold text-sm transition-colors border-b-2 ${activeTab === 'profile'
              ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]'
              : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
          >
            Basic Info
          </button>
          <button
            onClick={() => setActiveTab('summary')}
            type="button"
            role="tab"
            className={`-mb-px min-h-[44px] px-3 font-semibold text-sm transition-colors border-b-2 ${activeTab === 'summary'
              ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]'
              : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
          >
            Summary
          </button>
          <button
            onClick={() => setActiveTab('context')}
            type="button"
            role="tab"
            className={`-mb-px min-h-[44px] px-3 font-semibold text-sm transition-colors border-b-2 ${activeTab === 'context'
              ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]'
              : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
          >
            Clinical Context (JSON)
          </button>
        </div>

        {/* Content */}
        <div className="cc-scroll flex-1 min-h-0 overflow-y-auto p-6">
          {activeTab === 'profile' ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-[13px] font-medium text-gray-600 mb-1.5">First Name</label>
                  <input
                    type="text"
                    value={firstName}
                    onChange={e => setFirstName(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[15px] border border-gray-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30 focus:border-[var(--brand-primary)]"
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-gray-600 mb-1.5">Last Name</label>
                  <input
                    type="text"
                    value={lastName}
                    onChange={e => setLastName(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[15px] border border-gray-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30 focus:border-[var(--brand-primary)]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[13px] font-medium text-gray-600 mb-1.5">Phone Number</label>
                <input
                  type="text"
                  value={patient.phone}
                  disabled
                  className="w-full px-3.5 py-2.5 text-[15px] bg-gray-50 border border-gray-200 rounded-xl text-gray-600 cursor-not-allowed"
                />
              </div>

              <div>
                <label className="block text-[13px] font-medium text-gray-600 mb-1.5">Language</label>
                <div className="w-full px-3.5 py-2.5 text-[15px] bg-gray-50 border border-gray-200 rounded-xl text-gray-600">
                  {patient.language === 'es' ? 'Spanish' : 'English'}
                </div>
              </div>

              <div>
                <label className="block text-[13px] font-medium text-gray-600 mb-1.5">Disease Phase</label>
                <div className="w-full px-3.5 py-2.5 text-[15px] bg-gray-50 border border-gray-200 rounded-xl text-gray-600 capitalize">
                  {patient.diseasePhase?.replace(/-/g, ' ') || 'Not recorded'}
                </div>
              </div>
            </div>
          ) : activeTab === 'summary' ? (
            <div className="space-y-6">
              {/* Demographics */}
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Demographics</h3>
                <div className="space-y-2">
                  <div className="flex gap-2 text-[15px]">
                    <span className="shrink-0 text-sm text-gray-600 w-32">Name:</span>
                    <span className="text-gray-900">{patient.firstName} {patient.lastName}</span>
                  </div>
                  {contextData.age && (
                    <div className="flex gap-2 text-[15px]">
                      <span className="shrink-0 text-sm text-gray-600 w-32">Age:</span>
                      <span className="text-gray-900">{contextData.age} years old</span>
                    </div>
                  )}
                  {contextData.gender && (
                    <div className="flex gap-2 text-[15px]">
                      <span className="shrink-0 text-sm text-gray-600 w-32">Gender:</span>
                      <span className="text-gray-900 capitalize">{contextData.gender}</span>
                    </div>
                  )}
                  {contextData.race && (
                    <div className="flex gap-2 text-[15px]">
                      <span className="shrink-0 text-sm text-gray-600 w-32">Race:</span>
                      <span className="text-gray-900">{contextData.race}</span>
                    </div>
                  )}
                  <div className="flex gap-2 text-[15px]">
                    <span className="shrink-0 text-sm text-gray-600 w-32">Language:</span>
                    <span className="text-gray-900">{patient.language === 'es' ? 'Spanish' : 'English'}</span>
                  </div>
                </div>
              </div>

              {/* Background Information */}
              {(contextData as any).backgroundInfo && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Background</h3>
                  <p className="text-[15px] text-gray-900 whitespace-pre-line break-words leading-7">{(contextData as any).backgroundInfo}</p>
                </div>
              )}

              {/* Social Context */}
              {(contextData as any).socialContext && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Social Context</h3>
                  <p className="text-[15px] text-gray-900 whitespace-pre-line break-words leading-7">{(contextData as any).socialContext}</p>
                </div>
              )}

              {/* Family Information */}
              {(contextData as any).familyInfo && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Family & Support System</h3>
                  <p className="text-[15px] text-gray-900 whitespace-pre-line break-words leading-7">{(contextData as any).familyInfo}</p>
                </div>
              )}

              {/* Medical Information */}
              {((contextData as any).diagnosis || (contextData as any).medications || (contextData as any).ejectionFraction) && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Medical Information</h3>
                  <div className="space-y-3">
                    {patient.diseasePhase && (
                      <div>
                        <span className="text-[13px] font-medium text-gray-600">Disease Phase:</span>
                        <p className="text-gray-900 mt-1 capitalize">{patient.diseasePhase.replace(/-/g, ' ')}</p>
                      </div>
                    )}
                    {(contextData as any).ejectionFraction && (
                      <div>
                        <span className="text-[13px] font-medium text-gray-600">Ejection Fraction:</span>
                        <p className="text-gray-900 mt-1">{(contextData as any).ejectionFraction}</p>
                      </div>
                    )}
                    {(contextData as any).diagnosis && (
                      <div>
                        <span className="text-[13px] font-medium text-gray-600">Diagnosis:</span>
                        <p className="text-gray-900 mt-1">{(contextData as any).diagnosis}</p>
                      </div>
                    )}
                    {(contextData as any).medications && (
                      <div>
                        <span className="text-[13px] font-medium text-gray-600">Medications:</span>
                        <div className="text-gray-900 mt-1">
                          {Array.isArray((contextData as any).medications) ? (
                            <ul className="list-disc list-inside space-y-1">
                              {(contextData as any).medications.map((med: string, idx: number) => (
                                <li key={idx}>{med}</li>
                              ))}
                            </ul>
                          ) : (
                            <p>{(contextData as any).medications}</p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Recent Hospitalizations */}
              {(contextData as any).recentHospitalizations && Array.isArray((contextData as any).recentHospitalizations) && (contextData as any).recentHospitalizations.length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Recent Hospitalizations</h3>
                  <div className="space-y-2">
                    {(contextData as any).recentHospitalizations.map((hosp: any, idx: number) => (
                      <div key={idx} className="flex items-start gap-3 rounded-xl border border-gray-200 p-3">
                        <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-amber-700">
                          {hosp.date}
                        </span>
                        <div className="min-w-0 break-words text-[15px] text-gray-900">{hosp.reason}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Key Concerns */}
              {(contextData as any).keyConcerns && Array.isArray((contextData as any).keyConcerns) && (contextData as any).keyConcerns.length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Key Concerns</h3>
                  <ul className="list-disc list-inside space-y-1 text-gray-900">
                    {(contextData as any).keyConcerns.map((concern: string, idx: number) => (
                      <li key={idx}>{concern}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Emotional State */}
              {(contextData as any).emotionalState && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Emotional State</h3>
                  <p className="text-[15px] text-gray-900 whitespace-pre-line break-words leading-7">{(contextData as any).emotionalState}</p>
                </div>
              )}

              {/* Past Needs & History */}
              {(contextData as any).pastNeeds && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Past Needs & History</h3>
                  <p className="text-[15px] text-gray-900 whitespace-pre-line break-words leading-7">{(contextData as any).pastNeeds}</p>
                </div>
              )}

              {/* Case Manager Notes */}
              {(contextData as any).caseManagerNotes && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-gray-600 mb-3">Case Manager Notes</h3>
                  <div className="bg-blue-50 border border-blue-200 rounded-xl p-4">
                    <p className="text-[15px] text-gray-900 whitespace-pre-line break-words leading-7">{(contextData as any).caseManagerNotes}</p>
                  </div>
                </div>
              )}

              {/* Last Updated Info */}
              {((contextData as any).lastUpdated || (contextData as any).updatedBy) && (
                <div className="border-t pt-4 mt-6">
                  <div className="text-[13px] text-gray-600 space-y-1">
                    {(contextData as any).updatedBy && (
                      <div>Updated by: {(contextData as any).updatedBy}</div>
                    )}
                    {(contextData as any).lastUpdated && (
                      <div>Last updated: {new Date((contextData as any).lastUpdated).toLocaleString()}</div>
                    )}
                  </div>
                </div>
              )}

              {/* Show message if no data available */}
              {!contextData.age && !(contextData as any).backgroundInfo && !(contextData as any).socialContext && !(contextData as any).familyInfo && !(contextData as any).diagnosis && !(contextData as any).medications && (
                <div className="cc-empty">
                  <strong>No additional patient information available.</strong>
                  <p>Add context in the "Clinical Context (JSON)" tab.</p>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="bg-blue-50 border border-blue-200 p-4 rounded-xl mb-4">
                <p className="text-sm leading-6 text-blue-800">
                  This context is used by the AI to understand the patient's background, medical history, and social situation.
                </p>
              </div>

              <div>
                <label className="block text-[13px] font-medium text-gray-600 mb-1.5">Clinical Context (JSON)</label>
                <textarea
                  value={rawContext}
                  onChange={e => setRawContext(e.target.value)}
                  rows={15}
                  className="w-full px-3.5 py-2.5 border border-gray-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30 focus:border-[var(--brand-primary)] font-mono text-sm leading-6"
                  placeholder="{}"
                />
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-200 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="cc-btn"
          >
            Cancel
          </button>
          <button
            onClick={activeTab === 'profile' ? handleSaveProfile : activeTab === 'context' ? handleSaveContext : onClose}
            disabled={loading || activeTab === 'summary'}
            type="button"
            className="cc-btn cc-btn--primary"
          >
            {activeTab === 'summary' ? 'View Only' : loading ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}

