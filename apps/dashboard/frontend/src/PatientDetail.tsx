/**
 * Patient Detail Component
 * Redesigned to match MedComm design system
 */

import { useState, useEffect, useCallback } from 'react';
import { api, type Escalation, type Message, type Patient, type CallHistoryEntry } from './api';
import { getCallHistory, getPhoneHistory, updatePatientProfile } from './api';
import { dashboardWS } from './lib/dashboard-websocket';
import DiseaseEpisodeSection from './components/DiseaseEpisodeSection';
import PatientProfileSummary from './components/PatientProfileSummary';
import PatientSummaryModal from './components/PatientSummaryModal';
import DischargeSummaryUpload from './components/DischargeSummaryUpload';
import EditPatientModal from './components/patients/EditPatientModal';
import { callOutcomeLabel, callOutcomeTone } from './lib/callOutcome';

interface PhoneChangeEntry {
  oldPhone: string;
  newPhone: string;
  changedBy: string;
  reason?: string;
  changedAt: string;
}

export default function PatientDetail({ patientId }: { patientId: string }) {
  const [patient, setPatient] = useState<Patient | null>(null);
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [callHistory, setCallHistory] = useState<CallHistoryEntry[]>([]);
  const [phoneHistory, setPhoneHistory] = useState<PhoneChangeEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'escalations' | 'messages' | 'calls' | 'phone'>('escalations');
  const [editingProfile, setEditingProfile] = useState(false);
  const [profileForm, setProfileForm] = useState({ firstName: '', lastName: '' });
  const [notification, setNotification] = useState<string | null>(null);
  const [showSummaryModal, setShowSummaryModal] = useState(false);
  const [summaryPatient, setSummaryPatient] = useState<Patient | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);

  const fetchPatientData = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const [patientDetails, messagesData, callHistoryData, phoneHistoryData] = await Promise.all([
        api.getPatient(patientId),
        api.getMessages(patientId),
        getCallHistory(patientId).catch(() => ({ calls: [] })),
        getPhoneHistory(patientId).catch(() => ({ history: [] })),
      ]);

      setPatient(patientDetails.patient);
      setProfileForm({
        firstName: patientDetails.patient.firstName || '',
        lastName: patientDetails.patient.lastName || '',
      });
      setEscalations((patientDetails.escalations as Escalation[]) || []);
      setMessages(messagesData || []);
      setCallHistory((callHistoryData.calls as CallHistoryEntry[]) || []);
      setPhoneHistory((phoneHistoryData.history as PhoneChangeEntry[]) || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load patient data');
    } finally {
      setLoading(false);
    }
  }, [patientId]);

  useEffect(() => {
    fetchPatientData();

    // Connect to WebSocket for real-time updates
    dashboardWS.connect().catch(error => {
      console.error('Failed to connect to dashboard WebSocket:', error);
    });

    // Listen for new escalation events
    const unsubscribe = dashboardWS.on('escalation:created', (escalation: Escalation) => {
      if (escalation.patientId === patientId) {
        console.log('Received new escalation via WebSocket for this patient:', escalation);
        setNotification(`New ${escalation.level} escalation: ${escalation.reason}`);
        playNotificationSound();
        setTimeout(() => setNotification(null), 5000);
        
        // Refresh patient data to show new escalation
        fetchPatientData();
      }
    });

    return () => {
      unsubscribe();
    };
  }, [patientId, fetchPatientData]);

  const playNotificationSound = () => {
    try {
      const audio = new Audio('data:audio/wav;base64,UklGRnoGAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQoGAACBhYqFbF1fdJivrJBhNjVgodDbq2EcBj+a2/LDciUFLIHO8tiJNwgZaLvt559NEAxQp+PwtmMcBjiR1/LMeSwFJHfH8N2QQAoUXrTp66hVFApGn+DyvmwhBzSM0fPTgjMGHm7A7+OZSA0PVqzn77FdGAg+mtrz');
      audio.volume = 0.3;
      audio.play().catch(() => { });
    } catch {
      // Fail silently
    }
  };

  const handleUpdateProfile = async () => {
    try {
      await updatePatientProfile(patientId, profileForm.firstName, profileForm.lastName);
      setEditingProfile(false);
      await fetchPatientData();
    } catch (err) {
      alert('Failed to update profile: ' + (err instanceof Error ? err.message : 'Unknown error'));
    }
  };

  const handleUpdateEscalationStatus = async (escalationId: string, newStatus: string) => {
    try {
      console.log('[PatientDetail] Updating escalation status:', { escalationId, newStatus });
      await api.updateEscalationStatus(escalationId, newStatus as 'unreviewed' | 'reviewed' | 'resolved');
      console.log('[PatientDetail] Status updated successfully');
      await fetchPatientData();
    } catch (err) {
      console.error('[PatientDetail] Error updating status:', err);
      alert('Failed to update status: ' + (err instanceof Error ? err.message : 'Unknown error'));
    }
  };

  const handleOpenSummary = async () => {
    if (!patient) return;
    setSummaryLoading(true);
    try {
      const full = await api.getPatient(patientId);
      setSummaryPatient(full.patient);
    } catch (err) {
      console.error('Failed to load full patient record, using cached patient', err);
      setSummaryPatient(patient);
    } finally {
      setShowSummaryModal(true);
      setSummaryLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-center">
          <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-[var(--brand-primary)]"></div>
          <p className="mt-4 text-[var(--fg-muted)]">Loading patient data...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-center">
          <div className="text-[#c45f56] text-xl mb-4">⚠️ {error}</div>
          <a href="/" className="px-4 py-2 bg-[var(--brand-primary)] text-white rounded-lg hover:opacity-90 transition-opacity inline-block">
            Back to Dashboard
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white">
      {/* Notification Banner */}
      {notification && (
        <div className="bg-[var(--brand-accent)] text-white px-6 py-3 text-center font-medium animate-fade-in sticky top-0 z-50">
          {notification}
        </div>
      )}

      {/* Header */}
      <div className="">
        <div className="h-20 flex items-center justify-between px-6 bg-white">
          <div className="flex items-center gap-3">
            <a href="/" className="text-[var(--brand-primary)] hover:opacity-80">
              ← Back
            </a>
            <div className="w-12 h-12 rounded-full bg-brand-gradient flex items-center justify-center text-white font-bold text-xl">
              {patient?.firstName?.[0] || patient?.lastName?.[0] || patient?.phone.slice(-2) || 'P'}
            </div>
            {!editingProfile ? (
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-2xl font-bold text-fg">
                    {patient?.firstName && patient?.lastName
                      ? `${patient.firstName} ${patient.lastName}`
                      : patient?.firstName || patient?.lastName || `Patient: ${patient?.phone}`}
                  </h1>
                  <button
                    onClick={() => setEditingProfile(true)}
                    className="text-gray-400 hover:text-gray-600"
                  >
                    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                    </svg>
                  </button>
                </div>
                <p className="text-sm text-fg-muted">
                  {patient?.phone} | Language: {patient?.language.toUpperCase()}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="First Name"
                    value={profileForm.firstName}
                    onChange={(e) => setProfileForm({ ...profileForm, firstName: e.target.value })}
                    className="px-2 py-1 border border-gray-300 rounded"
                  />
                  <input
                    type="text"
                    placeholder="Last Name"
                    value={profileForm.lastName}
                    onChange={(e) => setProfileForm({ ...profileForm, lastName: e.target.value })}
                    className="px-2 py-1 border border-gray-300 rounded"
                  />
                  <button
                    onClick={handleUpdateProfile}
                    className="px-3 py-1 bg-blue-600 text-white rounded hover:bg-blue-700"
                  >
                    Save
                  </button>
                  <button
                    onClick={() => setEditingProfile(false)}
                    className="px-3 py-1 bg-gray-300 text-gray-700 rounded hover:bg-gray-400"
                  >
                    Cancel
                  </button>
                </div>
                <p className="text-sm text-fg-muted">
                  {patient?.phone} | Language: {patient?.language.toUpperCase()}
                </p>
              </div>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={handleOpenSummary}
              disabled={!patient || summaryLoading}
              className="px-4 py-2 border border-gray-200 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm font-medium disabled:opacity-50"
            >
              {summaryLoading ? 'Loading...' : 'View Patient Case'}
            </button>
            <button
              onClick={() => setShowEditModal(true)}
              className="px-4 py-2 border border-gray-200 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm font-medium"
              disabled={!patient}
            >
              Edit Patient
            </button>
            {patient && (
              <DischargeSummaryUpload
                patientId={patientId}
                size="sm"
                onUploaded={() => {
                  fetchPatientData();
                }}
              />
            )}
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="border-b border-[var(--border)] bg-[var(--bg-elevated)]">
        <div className="max-w-7xl mx-auto px-6">
          <div className="flex gap-6">
            <button
              onClick={() => setActiveTab('escalations')}
              className={`py-4 px-2 font-medium transition-colors border-b-2 ${activeTab === 'escalations'
                  ? 'border-[var(--brand-primary)] text-[var(--fg)]'
                  : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
            >
              Escalations ({escalations.length})
            </button>
            <button
              onClick={() => setActiveTab('messages')}
              className={`py-4 px-2 font-medium transition-colors border-b-2 ${activeTab === 'messages'
                  ? 'border-[var(--brand-primary)] text-[var(--fg)]'
                  : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
            >
              Messages ({messages.length})
            </button>
            <button
              onClick={() => setActiveTab('calls')}
              className={`py-4 px-2 font-medium transition-colors border-b-2 ${activeTab === 'calls'
                  ? 'border-[var(--brand-primary)] text-[var(--fg)]'
                  : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
            >
              Call History ({callHistory.length})
            </button>
            <button
              onClick={() => setActiveTab('phone')}
              className={`py-4 px-2 font-medium transition-colors border-b-2 ${activeTab === 'phone'
                  ? 'border-[var(--brand-primary)] text-[var(--fg)]'
                  : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
            >
              Phone History ({phoneHistory.length})
            </button>
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="max-w-7xl mx-auto px-6 py-8">
        {activeTab === 'escalations' && (
          <div className="space-y-4">
            {/* Disease Episode Section */}
            {patient?.diseasePhase && patient.diseasePhase !== 'unknown' && (
              <div className="card p-6">
                <h3 className="text-lg font-semibold text-[var(--fg)] mb-4">Disease Episode</h3>
                <DiseaseEpisodeSection
                  diseasePhase={patient.diseasePhase}
                  diseasePhaseSince={patient.diseasePhaseSince}
                />
              </div>
            )}

            {/* Patient Profile Summary */}
            {patient?.caseContext && (
              <div className="card p-6">
                <PatientProfileSummary
                  profile={typeof patient.caseContext === 'string'
                    ? JSON.parse(patient.caseContext)
                    : patient.caseContext}
                  patientName={`${patient?.firstName || ''} ${patient?.lastName || ''}`.trim()}
                />
              </div>
            )}

            {escalations.length === 0 ? (
              <div className="card p-12 text-center text-[var(--fg-muted)]">
                No escalations found for this patient
              </div>
            ) : (
              escalations.map((esc) => (
                <div key={esc.id} className="card p-6">
                  <div className="flex items-start justify-between mb-4">
                    <div className="flex-1">
                      <div className="flex items-center gap-3 mb-2">
                        <span className={`inline-flex px-3 py-1 rounded-full text-xs font-semibold ${esc.level === 'emergency' ? 'bg-[#EF4444]/20 text-[#c45f56]' :
                            esc.level === 'urgent' ? 'bg-[#BBBAD9]/30 text-[#7c7bad]' :
                              'bg-[#A7CFF2]/20 text-[#5a8ab5]'
                          }`}>
                          {esc.level.toUpperCase()}
                        </span>
                        <span className="text-[var(--fg-muted)] text-sm">
                          {esc.promptType.replace(/-/g, ' ').toUpperCase()}
                        </span>
                        <span className="text-[var(--fg-muted)] text-sm">
                          {new Date(esc.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <h3 className="text-lg font-semibold text-[var(--fg)] mb-2">{esc.reason}</h3>
                      {esc.recommendation && (
                        <p className="text-[var(--fg-muted)] mb-3">
                          <strong>Recommendation:</strong> {esc.recommendation}
                        </p>
                      )}
                      {esc.messageContext && (
                        <div className="bg-[var(--bg-elevated)] p-3 rounded-lg text-sm">
                          <strong className="text-[var(--fg)]">Context:</strong>
                          <p className="text-[var(--fg-muted)] mt-1 whitespace-pre-wrap">
                            {esc.messageContext}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className={`inline-flex px-3 py-1 rounded-full text-xs font-semibold ${esc.status === 'unreviewed' ? 'bg-[#BBBAD9]/30 text-[#7c7bad]' :
                        esc.status === 'reviewed' ? 'bg-[#A7CFF2]/20 text-[#5a8ab5]' :
                          'bg-gray-100 text-gray-600'
                      }`}>
                      Status: {esc.status}
                    </span>
                    <div className="flex gap-2">
                      {esc.status === 'unreviewed' && (
                        <button
                          onClick={() => handleUpdateEscalationStatus(esc.id, 'reviewed')}
                          className="px-3 py-1 bg-green-500 text-white rounded-md hover:bg-green-600 transition-colors text-sm"
                        >
                          Mark Reviewed
                        </button>
                      )}
                      {(esc.status === 'unreviewed' || esc.status === 'reviewed') && (
                        <button
                          onClick={() => handleUpdateEscalationStatus(esc.id, 'resolved')}
                          className="px-3 py-1 bg-blue-500 text-white rounded-md hover:bg-blue-600 transition-colors text-sm"
                        >
                          Mark Resolved
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'messages' && (
          <div className="space-y-3">
            {messages.length === 0 ? (
              <div className="card p-12 text-center text-[var(--fg-muted)]">
                No messages found for this patient
              </div>
            ) : (
              messages.map((msg) => (
                <div key={msg.id} className={`card p-4 ${msg.direction === 'inbound' ? 'bg-[var(--bg-elevated)]' : ''}`}>
                  <div className="flex items-start gap-3">
                    <div className={`w-10 h-10 rounded-full flex items-center justify-center text-white font-semibold ${msg.direction === 'inbound' ? 'bg-[var(--brand-primary)]' : 'bg-[var(--brand-accent)]'
                      }`}>
                      {msg.direction === 'inbound' ? 'P' : 'AI'}
                    </div>
                    <div className="flex-1">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-semibold text-[var(--fg)]">
                          {msg.direction === 'inbound' ? 'Patient' : 'AI Care Companion'}
                        </span>
                        <span className="text-xs text-[var(--fg-muted)]">
                          {new Date(msg.timestamp).toLocaleString()}
                        </span>
                      </div>
                      <p className="text-[var(--fg)] whitespace-pre-wrap">{msg.body}</p>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'calls' && (
          <div className="space-y-4">
            {callHistory.length === 0 ? (
              <div className="card p-12 text-center text-[var(--fg-muted)]">
                No call history found for this patient
              </div>
            ) : (
              <div className="card overflow-hidden">
                <table className="min-w-full">
                  <thead className="bg-[var(--bg-elevated)]">
                    <tr>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Call SID
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Status
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Duration
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Initiated By
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Escalations
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Date
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {callHistory.map((call, index) => (
                      <tr key={index} className="hover:bg-gray-50">
                        <td className="px-6 py-4 text-sm text-[var(--fg)] font-mono">
                          {call.callSid ? call.callSid.slice(-8) : 'Pre-dial'}
                        </td>
                        <td className="px-6 py-4">
                          <span className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-medium ${callOutcomeTone(call) === 'stable' ? 'bg-emerald-50 text-emerald-800' :
                              callOutcomeTone(call) === 'high' ? 'bg-red-100 text-red-800' :
                                'bg-amber-50 text-amber-800'
                            }`}>
                            {callOutcomeLabel(call)}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg-muted)]">
                          {call.duration ? `${call.duration}s` : 'N/A'}
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg)]">
                          {call.initiatedBy}
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg)]">
                          {call.escalationsTriggered || 0}
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg-muted)]">
                          {new Date(call.createdAt).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {activeTab === 'phone' && (
          <div className="space-y-4">
            {phoneHistory.length === 0 ? (
              <div className="card p-12 text-center text-[var(--fg-muted)]">
                No phone change history found for this patient
              </div>
            ) : (
              <div className="card overflow-hidden">
                <table className="min-w-full">
                  <thead className="bg-[var(--bg-elevated)]">
                    <tr>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Old Phone
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        New Phone
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Changed By
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Reason
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase">
                        Date
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {phoneHistory.map((change, index) => (
                      <tr key={index} className="hover:bg-gray-50">
                        <td className="px-6 py-4 text-sm text-[var(--fg-muted)] font-mono">
                          {change.oldPhone}
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg)] font-mono font-semibold">
                          {change.newPhone}
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg)]">
                          {change.changedBy}
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg-muted)]">
                          {change.reason || 'No reason provided'}
                        </td>
                        <td className="px-6 py-4 text-sm text-[var(--fg-muted)]">
                          {new Date(change.changedAt).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {showSummaryModal && (summaryPatient || patient) && (
        <PatientSummaryModal
          patient={(summaryPatient || patient)!}
          onClose={() => {
            setShowSummaryModal(false);
            setSummaryPatient(null);
          }}
          onUpdate={() => {
            fetchPatientData();
            setSummaryPatient(null);
          }}
        />
      )}
      {showEditModal && patient && (
        <EditPatientModal
          patient={patient}
          onClose={() => setShowEditModal(false)}
          onSaved={(updated) => {
            setPatient(updated);
            setShowEditModal(false);
            fetchPatientData();
          }}
        />
      )}
    </div>
  );
}
