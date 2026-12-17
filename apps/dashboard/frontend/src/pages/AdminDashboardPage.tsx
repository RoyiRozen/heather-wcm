/**
 * Admin Dashboard Page
 * Shows all registered users with active sessions and allows viewing session transcripts
 */

import { useState, useEffect, type CSSProperties, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import {
  Clock,
  MessageSquare,
  Siren,
  Users as UsersIcon,
  FileSearch,
  Activity,
  Phone,
  Pencil,
  Plus,
  Trash2,
  Check,
  ShieldAlert,
  GraduationCap,
  Gauge,
  TrendingUp,
  Wrench,
  Building2,
  MapPinned,
  PauseOctagon,
  ArrowLeft,
  ArrowLeftRight,
  ChevronRight,
  ExternalLink,
  Eye,
  Search,
  ShieldCheck,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { api, getEdTransitionsStatus, getInvestigatorReportStatus } from '../api';
import ClinicalMonitoringTab from '../components/admin/ClinicalMonitoringTab';
import SafetyAuditsTab from '../components/admin/SafetyAuditsTab';
import JudgeAgreementPanel from '../components/admin/JudgeAgreementPanel';
import JudgeVolumePanel from '../components/admin/JudgeVolumePanel';
import OrganizationsTab from '../components/admin/OrganizationsTab';
import CareMapTab from '../components/admin/CareMapTab';
import FollowupDestinationsTab from '../components/admin/FollowupDestinationsTab';
import EhrConnectionsTab from '../components/admin/EhrConnectionsTab';
import InvestigatorsTab from '../components/admin/InvestigatorsTab';
import TesterResultsTab from '../components/admin/TesterResultsTab';
import { getEhrConnectionsStatus } from '../api/ehr-connections';
import ProtocolControlsTab from '../components/admin/ProtocolControlsTab';
import EdOnCallRosterCard from '../components/admin/EdOnCallRosterCard';
import NurseLineNumbersCard from '../components/admin/NurseLineNumbersCard';
import EdRosterGateBanner from '../components/admin/EdRosterGateBanner';
import SettingNameBanner from '../components/admin/SettingNameBanner';
import OutreachKillSwitch from '../components/admin/OutreachKillSwitch';
import CopyTranscriptButton from '../components/CopyTranscriptButton';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';
import { KpiCard, PageHeader, PageShell, Spinner } from '../components/command-center/primitives';
import '../lib/command-center/tokens.css';

interface User {
  id: string;
  email: string;
  name: string;
  role: string;
  createdAt: string;
  lastLogin: string | null;
  activeSessions?: number;
}

interface TranscriptMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

interface SessionTranscript {
  id: string;
  patientId: string;
  conversationId: string;
  messages: TranscriptMessage[];
  startedAt: string;
  updatedAt: string;
  createdByUserId: string | null;
  patient?: {
    id: string;
    firstName?: string;
    lastName?: string;
    phone: string;
  };
}

interface TranscriptSummary {
  id: string;
  patientId: string;
  conversationId: string;
  messageCount: number;
  startedAt: string;
  updatedAt: string;
  createdByUserId: string | null;
  patient?: {
    id: string;
    firstName?: string;
    lastName?: string;
    phone: string;
  };
}

interface DashboardMetrics {
  totalVoiceMinutes: number;
  totalOutboundMessages: number;
  escalationsNeedingReview: number;
}

// On-call roster entry (mirrors OnCallClinician in the API). role is a
// care-team label; minLevel/priorityOrder drive severity routing and the
// tiered paging fallback in escalation-paging.ts.
interface OnCallEntry {
  name: string;
  phone: string;
  role?: string;
  minLevel?: 'moderate' | 'urgent' | 'emergency';
  priorityOrder?: number;
  availableFrom?: string;
  availableUntil?: string;
}

const ON_CALL_ROLE_OPTIONS: { value: string; label: string }[] = [
  { value: 'clinician', label: 'Clinician on call' },
  { value: 'care_manager', label: 'Care manager' },
  { value: 'physician', label: 'Physician' },
  { value: 'nurse', label: 'Nurse' },
  { value: 'navigator', label: 'Navigator' },
  { value: 'pi', label: 'Principal investigator' },
  { value: 'other', label: 'Other' },
];

const onCallRoleLabel = (role?: string) =>
  ON_CALL_ROLE_OPTIONS.find((r) => r.value === role)?.label ?? 'Clinician on call';

const MIN_LEVEL_OPTIONS: { value: 'moderate' | 'urgent' | 'emergency'; label: string }[] = [
  { value: 'moderate', label: 'All severities' },
  { value: 'urgent', label: 'Urgent + Emergency' },
  { value: 'emergency', label: 'Emergency only' },
];

const AVG_CONVERSATION_TIME_MINUTES = 18;

const API_BASE = getPrimaryApiBaseUrl();

// Role pills: tinted fills with deepened text (never white-on-pale).
const rolePillStyle = (role: string): CSSProperties => {
  switch (role) {
    case 'admin':
      return { background: 'var(--cc-lavender-bg)', color: '#4f4e86', border: '1px solid #d9d8ec' };
    case 'clinician':
      return { background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)', border: '1px solid #cce3f7' };
    case 'care_manager':
    case 'case_manager':
      return { background: 'var(--cc-green-bg)', color: '#345c4c', border: '1px solid #cbe1d5' };
    case 'reviewer':
    case 'developer':
      return { background: 'var(--cc-amber-bg)', color: '#774f2f', border: '1px solid #ecd3b3' };
    default:
      return { background: '#f3f4f6', color: 'var(--cc-ink-soft)', border: '1px solid var(--cc-line)' };
  }
};
const RolePill = ({ role }: { role: string }) => (
  <span
    className="inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold"
    style={rolePillStyle(role)}
  >
    {role.replace(/_/g, ' ')}
  </span>
);

const BackLink = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => (
  <button
    type="button"
    onClick={onClick}
    className="mb-5 inline-flex items-center gap-1.5 text-sm font-semibold transition-colors hover:text-[var(--cc-slate)]"
    style={{ color: 'var(--cc-sky-deep)' }}
  >
    <ArrowLeft size={16} />
    {children}
  </button>
);

/**
 * Whether the "Follow-up destinations" tab belongs in the Admin nav.
 * Server-owned (FEATURE_ED_TRANSITIONS); any failure hides the tab, and the
 * router behind it 404s anyway while the flag is off.
 */
function useEdTransitionsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getEdTransitionsStatus()
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return enabled;
}

/** Close the loop: the EHR connections tab exists only while FEATURE_EHR_FHIR is on. */
function useEhrConnectionsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    getEhrConnectionsStatus()
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

/**
 * Weekly investigator report: the "Investigators" tab exists only while
 * FEATURE_WEEKLY_INVESTIGATOR_REPORT is on (the router 404s otherwise, which
 * hides the tab; any failure hides it too).
 */
/** True when the public tester workflow is on for this environment (its API answers; off = 404). */
function useTesterWorkflowEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .request<{ open?: boolean }>('/api/tester/config')
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.open));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

function useInvestigatorReportEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    getInvestigatorReportStatus()
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

// ED pilot (WS-B, 6.2.3): ED follow-up office hours form helpers.
const EDW_DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface EdOfficeHoursDto {
  timeZone: string;
  weekly: Array<{ day: number; open: string; close: string }>;
}

interface EdWhereToGoSettings {
  hours: EdOfficeHoursDto | null;
  afterHoursNumber: string;
}

interface EdWhereToGoDraft {
  timeZone: string;
  days: Array<{ open: boolean; from: string; to: string }>;
  afterHoursNumber: string;
}

function edWhereToGoToDraft(settings: EdWhereToGoSettings): EdWhereToGoDraft {
  const days = EDW_DAY_NAMES.map((_name, day) => {
    const window = settings.hours?.weekly.find((w) => w.day === day);
    return window ? { open: true, from: window.open, to: window.close } : { open: false, from: '09:00', to: '17:00' };
  });
  return { timeZone: settings.hours?.timeZone || 'America/New_York', days, afterHoursNumber: settings.afterHoursNumber };
}

function edWhereToGoDraftToHours(draft: EdWhereToGoDraft): EdOfficeHoursDto {
  return {
    timeZone: draft.timeZone.trim(),
    weekly: draft.days
      .map((d, day) => ({ day, open: d.from, close: d.to, on: d.open }))
      .filter((d) => d.on)
      .map(({ day, open, close }) => ({ day, open, close })),
  };
}

function describeEdOfficeHours(hours: EdOfficeHoursDto | null): string {
  if (!hours || hours.weekly.length === 0) return 'No hours set: Heather treats the office as closed';
  const days = hours.weekly.map((w) => `${EDW_DAY_NAMES[w.day] ?? w.day} ${w.open} to ${w.close}`).join(', ');
  return `${days} (${hours.timeZone})`;
}

export default function AdminDashboardPage() {
  const { t } = useI18n();
  const edTransitionsEnabled = useEdTransitionsEnabled();
  const ehrConnectionsEnabled = useEhrConnectionsEnabled();
  const investigatorReportEnabled = useInvestigatorReportEnabled();
  const testerWorkflowEnabled = useTesterWorkflowEnabled();
  // The Admin console keeps three components: Team (users), Audit (transcripts),
  // and Clinical Monitoring. Overview, Protocol Builder and Settings were removed;
  // On-Call Clinicians now lives directly on the page.
  const [view, setView] = useState<'users' | 'all_transcripts' | 'clinical_monitoring' | 'safety_audits' | 'judge_agreement' | 'judge_volume' | 'organizations' | 'care_map' | 'followup_destinations' | 'ehr_connections' | 'investigators' | 'tester_results' | 'protocol_controls'>('users');
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [userTranscripts, setUserTranscripts] = useState<SessionTranscript[]>([]);
  const [loadingTranscripts, setLoadingTranscripts] = useState(false);
  const [allTranscripts, setAllTranscripts] = useState<TranscriptSummary[]>([]);
  const [loadingAllTranscripts, setLoadingAllTranscripts] = useState(false);
  const [selectedTranscript, setSelectedTranscript] = useState<SessionTranscript | null>(null);
  const [loadingTranscriptDetails, setLoadingTranscriptDetails] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [transcriptSearchQuery, setTranscriptSearchQuery] = useState('');
  const [roleChangeUser, setRoleChangeUser] = useState<User | null>(null);
  const [changingRole, setChangingRole] = useState(false);
  const [roleChangeSuccess, setRoleChangeSuccess] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [clinicians, setClinicians] = useState<OnCallEntry[]>([]);
  const [editingClinicians, setEditingClinicians] = useState(false);
  const [clinicianDraft, setClinicianDraft] = useState<OnCallEntry[]>([]);
  const [savingClinicians, setSavingClinicians] = useState(false);
  const [phoneSuccess, setPhoneSuccess] = useState<string | null>(null);
  // CC-9 live transfer destinations (ED follow-up office / call center).
  const [transferNumbers, setTransferNumbers] = useState<{ edFollowUpOfficePhone: string; callCenterPhone: string }>({ edFollowUpOfficePhone: '', callCenterPhone: '' });
  const [editingTransferNumbers, setEditingTransferNumbers] = useState(false);
  const [transferDraft, setTransferDraft] = useState<{ edFollowUpOfficePhone: string; callCenterPhone: string }>({ edFollowUpOfficePhone: '', callCenterPhone: '' });
  const [savingTransferNumbers, setSavingTransferNumbers] = useState(false);
  const [transferSuccess, setTransferSuccess] = useState<string | null>(null);
  // ED pilot (WS-B, 6.2.3): the ED follow-up office hours and the after-hours reply number.
  const [edWhereToGo, setEdWhereToGo] = useState<EdWhereToGoSettings>({ hours: null, afterHoursNumber: '' });
  const [edWhereToGoDraft, setEdWhereToGoDraft] = useState<EdWhereToGoDraft>(() => edWhereToGoToDraft({ hours: null, afterHoursNumber: '' }));
  const [editingEdWhereToGo, setEditingEdWhereToGo] = useState(false);
  const [savingEdWhereToGo, setSavingEdWhereToGo] = useState(false);
  const [edWhereToGoSuccess, setEdWhereToGoSuccess] = useState<string | null>(null);
  // CC-4: paste a Twilio call SID → jump to the call's transcript / patient.
  const [callSidLookup, setCallSidLookup] = useState('');
  const [callSidLookupBusy, setCallSidLookupBusy] = useState(false);
  const [callSidLookupError, setCallSidLookupError] = useState<string | null>(null);

  const handleCallSidLookup = async () => {
    const sid = callSidLookup.trim();
    if (!sid || callSidLookupBusy) return;
    setCallSidLookupBusy(true);
    setCallSidLookupError(null);
    try {
      const result = await api.resolveCallSid(sid);
      if (result.transcriptId) {
        window.history.pushState({}, '', `/reviews/${result.transcriptId}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
      } else if (result.patientId) {
        window.history.pushState({}, '', `/clinician-dashboard/patient/${result.patientId}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
      } else {
        setCallSidLookupError('Call found, but not linked to a patient or transcript yet.');
      }
    } catch (err) {
      setCallSidLookupError(
        err instanceof Error && /404|not found/i.test(err.message)
          ? 'No call found for that SID.'
          : err instanceof Error
            ? err.message
            : 'Lookup failed'
      );
    } finally {
      setCallSidLookupBusy(false);
    }
  };

  // Get current user ID to prevent self-demotion
  const currentUserId = (() => {
    try {
      const storedUser = localStorage.getItem('user');
      if (storedUser) {
        return JSON.parse(storedUser).id;
      }
    } catch {
      // Ignore
    }
    return null;
  })();

  // Fetch all users + metrics + on-call clinicians on mount. Clinicians render
  // persistently on the page now, so they load up front.
  useEffect(() => {
    fetchUsers();
    fetchMetrics();
    fetchClinicians();
    fetchTransferNumbers();
    fetchEdWhereToGo();
  }, []);

  const fetchMetrics = async () => {
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/analytics`, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });
      if (response.ok) {
        const analyticsData = await response.json();
        const voiceMinutes = Math.round(
          Number(
            analyticsData.totalVoiceMinutes ??
            ((analyticsData.totalDurationSec ?? analyticsData.totalCallDurationSec ?? 0) / 60)
          )
        );
        setMetrics({
          totalVoiceMinutes: Number.isFinite(voiceMinutes) ? voiceMinutes : 0,
          totalOutboundMessages: Number(
            analyticsData.totalOutboundMessages ??
            analyticsData.messagesByDirection?.outbound ??
            0
          ),
          escalationsNeedingReview: Number(
            analyticsData.escalationsNeedingReview ??
            analyticsData.escalationsByStatus?.unreviewed ??
            0
          ),
        });
      }
    } catch (err) {
      console.error('Failed to fetch metrics:', err);
    }
  };

  const fetchUsers = async () => {
    try {
      setLoading(true);
      setError(null);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/users`, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        if (response.status === 403) {
          throw new Error('Access denied. Admin privileges required.');
        }
        throw new Error('Failed to fetch users');
      }

      const data = await response.json();
      setUsers(data.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch users');
    } finally {
      setLoading(false);
    }
  };

  const fetchAllTranscripts = async () => {
    try {
      setLoadingAllTranscripts(true);
      setError(null);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/transcripts?limit=300&offset=0`, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error('Failed to fetch transcripts');
      }

      const data = await response.json();
      setAllTranscripts((data.transcripts || []) as TranscriptSummary[]);
    } catch (err) {
      console.error('Error fetching all transcripts:', err);
      setAllTranscripts([]);
      setError(err instanceof Error ? err.message : 'Failed to fetch transcripts');
    } finally {
      setLoadingAllTranscripts(false);
    }
  };

  const fetchUserTranscripts = async (userId: string) => {
    try {
      setLoadingTranscripts(true);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/users/${userId}/transcripts`, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error('Failed to fetch transcripts');
      }

      const data = await response.json();

      setUserTranscripts(data.transcripts || []);
    } catch (err) {
      console.error('Error fetching transcripts:', err);
      setUserTranscripts([]);
    } finally {
      setLoadingTranscripts(false);
    }
  };

  const fetchTranscriptDetails = async (transcriptId: string): Promise<SessionTranscript | null> => {
    try {
      setLoadingTranscriptDetails(true);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/transcripts/${transcriptId}`, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error('Failed to fetch transcript details');
      }

      const data = await response.json();
      return data as SessionTranscript;
    } catch (err) {
      console.error('Error fetching transcript details:', err);
      setError('Failed to load transcript details');
      return null;
    } finally {
      setLoadingTranscriptDetails(false);
    }
  };

  const handleUserClick = (user: User) => {
    setSelectedUser(user);
    setSelectedTranscript(null);
    fetchUserTranscripts(user.id);
  };

  const handleSwitchToAllTranscripts = () => {
    setView('all_transcripts');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
    setTranscriptSearchQuery('');
    fetchAllTranscripts();
  };

  const handleSwitchToUsers = () => {
    setView('users');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const fetchClinicians = async () => {
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/settings/on-call-clinicians`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (response.ok) {
        const data = await response.json();
        setClinicians(data.clinicians || []);
      }
    } catch (err) {
      console.error('Failed to fetch clinicians:', err);
    }
  };

  const fetchTransferNumbers = async () => {
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/settings/transfer-numbers`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (response.ok) {
        const data = await response.json();
        setTransferNumbers({
          edFollowUpOfficePhone: data.edFollowUpOfficePhone || '',
          callCenterPhone: data.callCenterPhone || '',
        });
      }
    } catch (err) {
      console.error('Failed to fetch transfer numbers:', err);
    }
  };

  const handleSaveTransferNumbers = async () => {
    try {
      setSavingTransferNumbers(true);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/settings/transfer-numbers`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(transferDraft),
      });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to update transfer numbers');
      }
      const data = await response.json();
      setTransferNumbers({
        edFollowUpOfficePhone: data.edFollowUpOfficePhone || '',
        callCenterPhone: data.callCenterPhone || '',
      });
      setEditingTransferNumbers(false);
      setTransferSuccess('Transfer numbers updated successfully');
      setTimeout(() => setTransferSuccess(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update transfer numbers');
    } finally {
      setSavingTransferNumbers(false);
    }
  };

  const fetchEdWhereToGo = async () => {
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/settings/ed-where-to-go`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (response.ok) {
        const data = await response.json();
        setEdWhereToGo({ hours: data.edFollowUpOfficeHours ?? null, afterHoursNumber: data.edAfterHoursReplyNumber || '' });
      }
    } catch (err) {
      console.error('Failed to fetch ED office hours:', err);
    }
  };

  const handleSaveEdWhereToGo = async () => {
    try {
      setSavingEdWhereToGo(true);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/settings/ed-where-to-go`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          edFollowUpOfficeHours: edWhereToGoDraftToHours(edWhereToGoDraft),
          edAfterHoursReplyNumber: edWhereToGoDraft.afterHoursNumber,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to update the ED office hours');
      setEdWhereToGo({ hours: data.edFollowUpOfficeHours ?? null, afterHoursNumber: data.edAfterHoursReplyNumber || '' });
      setEditingEdWhereToGo(false);
      setEdWhereToGoSuccess('ED office hours updated');
      setTimeout(() => setEdWhereToGoSuccess(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update the ED office hours');
    } finally {
      setSavingEdWhereToGo(false);
    }
  };

  const handleSaveClinicians = async () => {
    const valid = clinicianDraft.filter(c => c.phone.trim());
    if (valid.length === 0) {
      setError('At least one clinician with a phone number is required');
      return;
    }
    try {
      setSavingClinicians(true);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/settings/on-call-clinicians`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ clinicians: valid }),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to update clinicians');
      }

      const data = await response.json();
      setClinicians(data.clinicians);
      setEditingClinicians(false);
      setPhoneSuccess('On-call clinicians updated successfully');
      setTimeout(() => setPhoneSuccess(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update clinicians');
    } finally {
      setSavingClinicians(false);
    }
  };

  const handleSwitchToClinicalMonitoring = () => {
    setView('clinical_monitoring');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToSafetyAudits = () => {
    setView('safety_audits');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToJudgeAgreement = () => {
    setView('judge_agreement');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToJudgeVolume = () => {
    setView('judge_volume');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToOrganizations = () => {
    setView('organizations');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToCareMap = () => {
    setView('care_map');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToEhrConnections = () => {
    setView('ehr_connections');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToFollowupDestinations = () => {
    setView('followup_destinations');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToInvestigators = () => {
    setView('investigators');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToTesterResults = () => {
    setView('tester_results');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };

  const handleSwitchToProtocolControls = () => {
    setView('protocol_controls');
    setSelectedUser(null);
    setSelectedTranscript(null);
    setUserTranscripts([]);
  };


  const handleBackToUsers = () => {
    setSelectedUser(null);
    setUserTranscripts([]);
    setSelectedTranscript(null);
  };

  const handleTranscriptClick = async (transcript: SessionTranscript) => {
    // Fetch fresh transcript data from API to ensure we have all messages
    const fullTranscript = await fetchTranscriptDetails(transcript.id);
    if (fullTranscript) {
      setSelectedTranscript(fullTranscript);
    } else {
      // Fallback to cached data if fetch fails
      setSelectedTranscript(transcript);
    }
  };

  const handleTranscriptSummaryClick = async (transcript: TranscriptSummary) => {
    const fullTranscript = await fetchTranscriptDetails(transcript.id);
    if (fullTranscript) {
      setSelectedTranscript(fullTranscript);
    }
  };

  const handleBackToTranscripts = () => {
    setSelectedTranscript(null);
  };

  const handleRoleChange = async (user: User, newRole: string) => {
    try {
      setChangingRole(true);
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${API_BASE}/api/admin/users/${user.id}/role`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: newRole }),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to update role');
      }

      // Update local state
      setUsers(prev => prev.map(u =>
        u.id === user.id ? { ...u, role: newRole } : u
      ));

      // Update selectedUser if viewing their details
      if (selectedUser?.id === user.id) {
        setSelectedUser({ ...selectedUser, role: newRole });
      }

      setRoleChangeSuccess(`${user.name}'s role updated to ${newRole}`);
      setTimeout(() => setRoleChangeSuccess(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update role');
    } finally {
      setChangingRole(false);
      setRoleChangeUser(null);
    }
  };

  const filteredUsers = users.filter(user =>
    user.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
    user.email.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const filteredTranscripts = allTranscripts.filter(tr => {
    const query = transcriptSearchQuery.toLowerCase();
    const searchString = tr.patient
      ? `${tr.patient.firstName || ''} ${tr.patient.lastName || ''} ${tr.patient.phone}`.toLowerCase()
      : 'unknown patient';
    return searchString.includes(query) || tr.conversationId.toLowerCase().includes(query);
  });

  const formatDate = (dateString: string | null) => {
    if (!dateString) return 'Never';
    return new Date(dateString).toLocaleString();
  };

  const formatRelativeTime = (dateString: string) => {
    const date = new Date(dateString);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMins / 60);
    const diffDays = Math.floor(diffHours / 24);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    return `${diffDays}d ago`;
  };

  // One role-change dialog, shared by the Team table and the user detail view.
  const ROLE_CHOICES: { value: string; label: string; desc: string; accent: string; tint: string; icon: ReactNode }[] = [
    { value: 'user', label: 'User', desc: t('admin.userRoleDesc'), accent: 'var(--cc-sky-deep)', tint: 'var(--cc-sky-bg)', icon: <UserIcon size={18} /> },
    { value: 'admin', label: 'Admin', desc: t('admin.adminRoleDesc'), accent: 'var(--cc-lavender-deep)', tint: 'var(--cc-lavender-bg)', icon: <ShieldCheck size={18} /> },
    { value: 'reviewer', label: 'Reviewer', desc: 'Can review completed conversations and QA annotations.', accent: 'var(--cc-amber)', tint: 'var(--cc-amber-bg)', icon: <FileSearch size={18} /> },
    { value: 'developer', label: 'Developer', desc: 'Engineering on-call: review comments, notifications, and prompt-revision approval.', accent: 'var(--cc-green)', tint: 'var(--cc-green-bg)', icon: <Wrench size={18} /> },
  ];

  const renderRoleChangeModal = () =>
    roleChangeUser && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        style={{ background: 'rgba(31,43,55,0.45)', backdropFilter: 'blur(3px)' }}
        role="dialog"
        aria-modal="true"
        aria-label={t('admin.changeRole')}
      >
        <div
          className="relative flex w-full max-w-md flex-col overflow-hidden bg-white"
          style={{ borderRadius: 20, boxShadow: 'var(--cc-shadow-lg)', maxHeight: '85vh' }}
        >
          <div className="flex items-start justify-between gap-3 px-6 py-5" style={{ borderBottom: '1px solid var(--cc-line)' }}>
            <div className="min-w-0">
              <h3 className="cc-display" style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-slate)' }}>{t('admin.changeRole')}</h3>
              <p className="mt-1 truncate text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                {t('admin.changeRoleFor')} <span className="font-semibold" style={{ color: 'var(--cc-slate)' }}>{roleChangeUser.name}</span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => setRoleChangeUser(null)}
              disabled={changingRole}
              aria-label="Close"
              className="rounded-lg p-2 transition-colors hover:bg-[var(--cc-sky-bg)]"
              style={{ color: 'var(--cc-ink-soft)' }}
            >
              <X size={18} />
            </button>
          </div>

          <div className="cc-scroll overflow-y-auto px-6 py-5">
            <div className="mb-5 flex items-center gap-3">
              <div
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-base font-semibold"
                style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}
              >
                {roleChangeUser.name.charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0">
                <p className="truncate font-semibold" style={{ color: 'var(--cc-slate)' }}>{roleChangeUser.name}</p>
                <p className="truncate text-sm" style={{ color: 'var(--cc-ink-soft)' }}>{roleChangeUser.email}</p>
              </div>
            </div>

            <p className="cc-eyebrow mb-3">{t('admin.selectNewRole')}</p>
            <div className="space-y-2.5">
              {ROLE_CHOICES.map((choice) => {
                const current = roleChangeUser.role === choice.value;
                return (
                  <button
                    key={choice.value}
                    type="button"
                    onClick={() => handleRoleChange(roleChangeUser, choice.value)}
                    disabled={changingRole || current}
                    className={`w-full rounded-xl p-4 text-left transition-colors ${current ? '' : 'hover:bg-[var(--cc-sky-bg)]'} ${changingRole ? 'cursor-not-allowed opacity-50' : ''}`}
                    style={{
                      border: '1px solid var(--cc-line-strong)',
                      outline: current ? '2px solid var(--cc-sky-deep)' : undefined,
                      outlineOffset: -1,
                      background: current ? 'var(--cc-sky-bg)' : '#fff',
                    }}
                  >
                    <div className="flex items-center gap-3">
                      <span
                        aria-hidden
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                        style={{ background: choice.tint, color: choice.accent }}
                      >
                        {choice.icon}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold" style={{ color: 'var(--cc-slate)' }}>{choice.label}</p>
                        <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>{choice.desc}</p>
                      </div>
                      {current && (
                        <span className="shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: '#fff', color: 'var(--cc-sky-deeper)', border: '1px solid #cce3f7' }}>
                          {t('admin.currentRole')}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end px-6 py-4" style={{ borderTop: '1px solid var(--cc-line)' }}>
            <button type="button" onClick={() => setRoleChangeUser(null)} disabled={changingRole} className="cc-btn">
              {t('common.cancel') || 'Cancel'}
            </button>
          </div>

          {changingRole && (
            <div className="absolute inset-0 flex items-center justify-center bg-white/80">
              <Spinner />
            </div>
          )}
        </div>
      </div>
    );

  // Render loading state for transcript details
  if (loadingTranscriptDetails) {
    return (
      <div className="cc-root">
        <PageShell narrow>
          <Spinner />
        </PageShell>
      </div>
    );
  }

  // Render transcript detail view
  if (selectedTranscript) {
    const conversationMessages = selectedTranscript.messages?.filter(m => m.role !== 'system') || [];

    return (
      <div className="cc-root">
        <PageShell narrow>
          <BackLink onClick={handleBackToTranscripts}>Back to Audit</BackLink>
          <PageHeader
            eyebrow="MedComm · Admin Console"
            title={t('admin.sessionTranscript')}
            sub={
              <>
                <span className="font-medium" style={{ color: 'var(--cc-slate)' }}>
                  {selectedTranscript.patient
                    ? `${selectedTranscript.patient.firstName || ''} ${selectedTranscript.patient.lastName || ''} (${selectedTranscript.patient.phone})`
                    : 'Unknown Patient'}
                </span>
                <span className="block text-sm">
                  Started: {formatDate(selectedTranscript.startedAt)} • Updated: {formatDate(selectedTranscript.updatedAt)}
                </span>
              </>
            }
            actions={
              selectedTranscript.patientId ? (
                <a href={`/patient/${selectedTranscript.patientId}`} className="cc-btn">
                  <ExternalLink size={15} />
                  View Full Patient History
                </a>
              ) : undefined
            }
          />

          {/* Transcript Messages */}
          <div className="cc-card max-w-4xl overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
              <h2 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
                {t('admin.conversationLog')}{' '}
                <span className="cc-mono text-sm font-medium" style={{ color: 'var(--cc-ink-soft)' }}>({conversationMessages.length} messages)</span>
              </h2>
              <CopyTranscriptButton messages={conversationMessages} label="Copy transcript" labels={{ assistant: 'Assistant' }} />
            </div>
            <div className="cc-scroll max-h-[640px] overflow-y-auto">
              {conversationMessages.length === 0 ? (
                <div className="cc-empty">
                  <MessageSquare size={24} style={{ color: 'var(--cc-ink-faint)' }} />
                  <strong>{t('admin.noMessages')}</strong>
                </div>
              ) : (
                conversationMessages.map((msg, idx) => {
                  const isUser = msg.role === 'user';
                  return (
                    <div
                      key={idx}
                      className="px-5 py-4"
                      style={{
                        background: isUser ? 'rgba(230,241,251,0.45)' : '#fff',
                        borderTop: idx === 0 ? undefined : '1px solid var(--cc-line)',
                      }}
                    >
                      <div className="flex items-start gap-3">
                        <div
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
                          style={
                            isUser
                              ? { background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }
                              : { background: 'var(--cc-red-bg)', color: '#8c3829' }
                          }
                        >
                          {isUser ? 'U' : 'AI'}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="mb-1 text-[13px] font-semibold" style={{ color: isUser ? 'var(--cc-sky-deeper)' : 'var(--cc-red)' }}>
                            {isUser ? t('admin.userInput') : t('admin.aiOutput')}
                          </p>
                          <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed" style={{ color: 'var(--cc-ink)' }}>{msg.content}</p>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </PageShell>
      </div>
    );
  }

  // Render user's transcripts view
  if (selectedUser) {
    return (
      <div className="cc-root">
        <PageShell narrow>
          <BackLink onClick={handleBackToUsers}>Back to Team</BackLink>
          <PageHeader
            eyebrow="MedComm · Admin Console"
            title={selectedUser.name}
            sub={selectedUser.email}
            actions={
              <>
                <RolePill role={selectedUser.role} />
                {selectedUser.id !== currentUserId && (
                  <button type="button" onClick={() => setRoleChangeUser(selectedUser)} className="cc-btn">
                    <ArrowLeftRight size={15} />
                    {t('admin.changeRole')}
                  </button>
                )}
              </>
            }
          />

          {/* User Stats */}
          <div className="mb-6 grid grid-cols-1 gap-4 md:grid-cols-3">
            {[
              { label: t('admin.memberSince'), value: formatDate(selectedUser.createdAt) },
              { label: t('admin.lastLogin'), value: formatDate(selectedUser.lastLogin) },
              { label: t('admin.totalSessions'), value: userTranscripts.length },
            ].map((stat) => (
              <div key={stat.label} className="cc-card p-5">
                <p className="cc-eyebrow">{stat.label}</p>
                <p className="cc-mono mt-2 text-lg font-semibold" style={{ color: 'var(--cc-slate)' }}>{stat.value}</p>
              </div>
            ))}
          </div>

          {/* Transcripts List */}
          <div className="cc-card overflow-hidden">
            <div className="px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
              <h2 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>{t('admin.sessionHistory')}</h2>
            </div>

            {loadingTranscripts ? (
              <div className="p-8">
                <Spinner />
              </div>
            ) : userTranscripts.length === 0 ? (
              <div className="cc-empty">
                <MessageSquare size={24} style={{ color: 'var(--cc-ink-faint)' }} />
                <strong>{t('admin.noSessions')}</strong>
              </div>
            ) : (
              <div>
                {userTranscripts.map((transcript, idx) => {
                  const messageCount = Array.isArray(transcript.messages)
                    ? transcript.messages.filter(m => m.role !== 'system').length
                    : 0;

                  return (
                    <button
                      key={transcript.id}
                      onClick={() => handleTranscriptClick(transcript)}
                      className="flex min-h-[64px] w-full items-center justify-between gap-3 px-5 py-3 text-left transition-colors hover:bg-[rgba(230,241,251,0.55)]"
                      style={{ borderTop: idx === 0 ? undefined : '1px solid var(--cc-line)' }}
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium" style={{ color: 'var(--cc-slate)' }}>
                          {transcript.patient
                            ? `${transcript.patient.firstName || ''} ${transcript.patient.lastName || ''}`.trim() || transcript.patient.phone
                            : 'Unknown Patient'
                          }
                        </p>
                        <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                          {messageCount} messages • {formatRelativeTime(transcript.updatedAt)}
                        </p>
                      </div>
                      <ChevronRight size={18} className="shrink-0" style={{ color: 'var(--cc-ink-faint)' }} />
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {renderRoleChangeModal()}
        </PageShell>
      </div>
    );
  }

  // On-Call Clinicians — rendered persistently on the console (was the Settings tab).
  const renderOnCallClinicians = () => (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.14, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card mb-6 overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            style={{ display: 'inline-flex', flexShrink: 0, alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 10, background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
          >
            <Phone size={16} />
          </span>
          <div>
            <h2 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>On-Call Care Team</h2>
            <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              Paged by SMS when Heather raises an escalation, routed by severity, with tier fallback.
            </p>
          </div>
        </div>
        {!editingClinicians && (
          <button
            onClick={() => {
              setClinicianDraft(clinicians.length > 0 ? clinicians.map((c) => ({ ...c })) : [{ name: '', phone: '' }]);
              setEditingClinicians(true);
            }}
            className="cc-btn"
          >
            <Pencil size={14} /> Edit
          </button>
        )}
      </div>

      {phoneSuccess && (
        <div className="cc-banner cc-banner--ok mx-5 mt-4" role="status">
          <Check size={16} className="mt-0.5 shrink-0" /> {phoneSuccess}
        </div>
      )}

      <div className="p-5">
        {editingClinicians ? (
          <div className="space-y-3">
            {clinicianDraft.map((c, idx) => (
              <div key={idx} className="space-y-3 rounded-xl p-4" style={{ border: '1px solid var(--cc-line)', background: '#f8fafc' }}>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="cc-mono flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold" style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}>
                    {idx + 1}
                  </div>
                  <input
                    type="text"
                    value={c.name}
                    onChange={(e) => {
                      const updated = [...clinicianDraft];
                      updated[idx] = { ...updated[idx], name: e.target.value };
                      setClinicianDraft(updated);
                    }}
                    placeholder="Name (e.g., Dr. Smith)"
                    className="min-w-[180px] flex-1 rounded-lg bg-white px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
                    style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                  />
                  <input
                    type="tel"
                    value={c.phone}
                    onChange={(e) => {
                      const updated = [...clinicianDraft];
                      updated[idx] = { ...updated[idx], phone: e.target.value };
                      setClinicianDraft(updated);
                    }}
                    placeholder="Phone (e.g., +12125550199)"
                    className="cc-mono min-w-[180px] flex-1 rounded-lg bg-white px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
                    style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                  />
                  {clinicianDraft.length > 1 && (
                    <button
                      onClick={() => setClinicianDraft(clinicianDraft.filter((_, i) => i !== idx))}
                      className="rounded-lg p-2 transition-all hover:bg-[var(--cc-red-bg)]"
                      style={{ color: 'var(--cc-red)' }}
                      title="Remove team member"
                      aria-label="Remove team member"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-3 pl-11">
                  <label className="flex items-center gap-2 text-[13px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                    Role
                    <select
                      value={c.role ?? 'clinician'}
                      onChange={(e) => {
                        const updated = [...clinicianDraft];
                        updated[idx] = { ...updated[idx], role: e.target.value };
                        setClinicianDraft(updated);
                      }}
                      className="rounded-lg bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
                      style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                    >
                      {ON_CALL_ROLE_OPTIONS.map((r) => (
                        <option key={r.value} value={r.value}>{r.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-2 text-[13px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                    Paged for
                    <select
                      value={c.minLevel ?? 'moderate'}
                      onChange={(e) => {
                        const updated = [...clinicianDraft];
                        updated[idx] = { ...updated[idx], minLevel: e.target.value as OnCallEntry['minLevel'] };
                        setClinicianDraft(updated);
                      }}
                      className="rounded-lg bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
                      style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                    >
                      {MIN_LEVEL_OPTIONS.map((l) => (
                        <option key={l.value} value={l.value}>{l.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-2 text-[13px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                    Tier
                    <input
                      type="number"
                      min={0}
                      value={c.priorityOrder ?? 0}
                      onChange={(e) => {
                        const updated = [...clinicianDraft];
                        const parsed = parseInt(e.target.value, 10);
                        updated[idx] = { ...updated[idx], priorityOrder: Number.isNaN(parsed) ? 0 : Math.max(0, parsed) };
                        setClinicianDraft(updated);
                      }}
                      className="cc-mono w-20 rounded-lg bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
                      style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                      title="Paging tier: tier 0 is paged first; higher tiers are the fallback chain"
                    />
                  </label>
                </div>
              </div>
            ))}

            <button
              onClick={() => setClinicianDraft([...clinicianDraft, { name: '', phone: '', role: 'clinician', minLevel: 'moderate', priorityOrder: 0 }])}
              className="flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition-colors hover:bg-[var(--cc-sky-bg)]"
              style={{ border: '1.5px dashed var(--cc-line-strong)', color: 'var(--cc-ink-soft)' }}
            >
              <Plus size={16} /> Add team member
            </button>

            <div className="flex items-center gap-3 pt-1">
              <button
                onClick={handleSaveClinicians}
                disabled={savingClinicians || !clinicianDraft.some((c) => c.phone.trim())}
                className="cc-btn cc-btn--primary"
              >
                {savingClinicians ? 'Saving…' : 'Save'}
              </button>
              <button
                onClick={() => setEditingClinicians(false)}
                disabled={savingClinicians}
                className="cc-btn"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : clinicians.length === 0 ? (
          <div className="cc-banner cc-banner--warn">
            <Siren size={17} className="mt-0.5 shrink-0" />
            <span>No care team configured yet. Add someone so escalations get paged.</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {clinicians.map((c, idx) => (
              <div
                key={idx}
                className="flex items-center gap-3 rounded-xl px-4 py-3"
                style={{ border: '1px solid var(--cc-line)', background: '#fff' }}
              >
                <div className="cc-display flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold" style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}>
                  {c.name ? c.name.charAt(0).toUpperCase() : idx + 1}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[15px] font-semibold" style={{ color: 'var(--cc-slate)' }}>
                    {c.name || 'Unnamed'}
                  </p>
                  <p className="cc-mono truncate text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>{c.phone}</p>
                  <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                    <span className="rounded-full px-2.5 py-0.5" style={{ background: '#f3f4f6', border: '1px solid var(--cc-line)' }}>
                      {onCallRoleLabel(c.role)}
                    </span>
                    <span className="rounded-full px-2.5 py-0.5" style={{ background: '#f3f4f6', border: '1px solid var(--cc-line)' }}>
                      {MIN_LEVEL_OPTIONS.find((l) => l.value === (c.minLevel ?? 'moderate'))?.label}
                    </span>
                    {(c.priorityOrder ?? 0) > 0 && (
                      <span className="rounded-full px-2.5 py-0.5" style={{ background: '#f3f4f6', border: '1px solid var(--cc-line)' }}>
                        Backup tier {c.priorityOrder}
                      </span>
                    )}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </motion.section>
  );

  // Call-transfer destinations (CC-9). Used by reroute_call when Heather
  // connects a patient to a human mid-call; blank falls back to the care team.
  const renderTransferNumbers = () => (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.18, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card mb-6 overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            style={{ display: 'inline-flex', flexShrink: 0, alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 10, background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
          >
            <Phone size={16} />
          </span>
          <div>
            <h2 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>Call Transfer Destinations</h2>
            <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              Where Heather connects a patient when they ask for a person. Blank falls back to the on-call care team.
            </p>
          </div>
        </div>
        {!editingTransferNumbers && (
          <button
            onClick={() => {
              setTransferDraft({ ...transferNumbers });
              setEditingTransferNumbers(true);
            }}
            className="cc-btn"
          >
            <Pencil size={14} /> Edit
          </button>
        )}
      </div>

      {transferSuccess && (
        <div className="cc-banner cc-banner--ok mx-5 mt-4" role="status">
          <Check size={16} className="mt-0.5 shrink-0" /> {transferSuccess}
        </div>
      )}

      <div className="p-5">
        <div className="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-2">
          {([
            { key: 'edFollowUpOfficePhone', label: 'ED follow-up office' },
            { key: 'callCenterPhone', label: 'Call center' },
          ] as const).map(({ key, label }) => (
            <div key={key}>
              <p className="cc-eyebrow mb-1.5">{label}</p>
              {editingTransferNumbers ? (
                <input
                  type="tel"
                  value={transferDraft[key]}
                  onChange={(e) => setTransferDraft({ ...transferDraft, [key]: e.target.value })}
                  placeholder="Phone (blank = care team fallback)"
                  className="cc-mono w-full rounded-lg bg-white px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]"
                  style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                />
              ) : (
                <p
                  className={transferNumbers[key] ? 'cc-mono text-base font-semibold' : 'text-sm'}
                  style={{ color: transferNumbers[key] ? 'var(--cc-slate)' : 'var(--cc-ink-soft)' }}
                >
                  {transferNumbers[key] || 'Not configured, falls back to care team'}
                </p>
              )}
            </div>
          ))}
        </div>

        {editingTransferNumbers && (
          <div className="flex items-center gap-3 pt-4">
            <button
              onClick={handleSaveTransferNumbers}
              disabled={savingTransferNumbers}
              className="cc-btn cc-btn--primary"
            >
              {savingTransferNumbers ? 'Saving…' : 'Save'}
            </button>
            <button
              onClick={() => setEditingTransferNumbers(false)}
              disabled={savingTransferNumbers}
              className="cc-btn"
            >
              Cancel
            </button>
          </div>
        )}
      </div>

      <div className="px-5 pb-5 pt-4" style={{ borderTop: '1px solid var(--cc-line)' }}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="cc-eyebrow mb-1">ED follow-up office hours</p>
            <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              Heather offers the office only inside these hours. With no hours set she treats it as closed.
            </p>
          </div>
          {!editingEdWhereToGo && (
            <button
              onClick={() => {
                setEdWhereToGoDraft(edWhereToGoToDraft(edWhereToGo));
                setEditingEdWhereToGo(true);
              }}
              className="cc-btn"
            >
              <Pencil size={14} /> Edit
            </button>
          )}
        </div>

        {edWhereToGoSuccess && (
          <div className="cc-banner cc-banner--ok mt-3" role="status">
            <Check size={16} className="mt-0.5 shrink-0" /> {edWhereToGoSuccess}
          </div>
        )}

        {editingEdWhereToGo ? (
          <div className="mt-3 space-y-3">
            <label className="block">
              <span className="cc-eyebrow mb-1.5 block">Time zone</span>
              <input
                type="text"
                value={edWhereToGoDraft.timeZone}
                onChange={(e) => setEdWhereToGoDraft({ ...edWhereToGoDraft, timeZone: e.target.value })}
                placeholder="America/New_York"
                className="w-full rounded-lg bg-white px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)] sm:w-72"
                style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              />
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {edWhereToGoDraft.days.map((day, index) => (
                <div key={EDW_DAY_NAMES[index]} className="flex flex-wrap items-center gap-2">
                  <label className="flex w-20 items-center gap-2 text-sm" style={{ color: 'var(--cc-ink)' }}>
                    <input
                      type="checkbox"
                      checked={day.open}
                      onChange={(e) => {
                        const days = edWhereToGoDraft.days.map((d, i) => (i === index ? { ...d, open: e.target.checked } : d));
                        setEdWhereToGoDraft({ ...edWhereToGoDraft, days });
                      }}
                    />
                    {EDW_DAY_NAMES[index]}
                  </label>
                  {(['from', 'to'] as const).map((field) => (
                    <input
                      key={field}
                      type="time"
                      aria-label={`${EDW_DAY_NAMES[index]} ${field === 'from' ? 'opens' : 'closes'}`}
                      disabled={!day.open}
                      value={day[field]}
                      onChange={(e) => {
                        const days = edWhereToGoDraft.days.map((d, i) => (i === index ? { ...d, [field]: e.target.value } : d));
                        setEdWhereToGoDraft({ ...edWhereToGoDraft, days });
                      }}
                      className="rounded-lg bg-white px-2 py-1.5 text-sm disabled:opacity-50"
                      style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                    />
                  ))}
                </div>
              ))}
            </div>
            <label className="block">
              <span className="cc-eyebrow mb-1.5 block">After-hours reply number</span>
              <input
                type="tel"
                value={edWhereToGoDraft.afterHoursNumber}
                onChange={(e) => setEdWhereToGoDraft({ ...edWhereToGoDraft, afterHoursNumber: e.target.value })}
                placeholder="Blank = the number on their discharge papers"
                className="cc-mono w-full rounded-lg bg-white px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)] sm:w-72"
                style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
              />
            </label>
            <div className="flex items-center gap-3 pt-1">
              <button onClick={handleSaveEdWhereToGo} disabled={savingEdWhereToGo} className="cc-btn cc-btn--primary">
                {savingEdWhereToGo ? 'Saving' : 'Save'}
              </button>
              <button onClick={() => setEditingEdWhereToGo(false)} disabled={savingEdWhereToGo} className="cc-btn">
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
            <div>
              <p className="cc-eyebrow mb-1">Open</p>
              <p className="text-sm" style={{ color: edWhereToGo.hours ? 'var(--cc-slate)' : 'var(--cc-ink-soft)' }}>
                {describeEdOfficeHours(edWhereToGo.hours)}
              </p>
            </div>
            <div>
              <p className="cc-eyebrow mb-1">After-hours reply number</p>
              <p
                className={edWhereToGo.afterHoursNumber ? 'cc-mono text-base font-semibold' : 'text-sm'}
                style={{ color: edWhereToGo.afterHoursNumber ? 'var(--cc-slate)' : 'var(--cc-ink-soft)' }}
              >
                {edWhereToGo.afterHoursNumber || 'Not set: the reply points to the number on their discharge papers'}
              </p>
            </div>
          </div>
        )}
      </div>
    </motion.section>
  );

  // Main admin console view
  const TABS: { key: typeof view; label: string; icon: typeof UsersIcon; onClick: () => void }[] = [
    { key: 'users', label: 'Team', icon: UsersIcon, onClick: handleSwitchToUsers },
    { key: 'all_transcripts', label: 'Audit', icon: FileSearch, onClick: handleSwitchToAllTranscripts },
    { key: 'clinical_monitoring', label: 'Clinical Monitoring', icon: Activity, onClick: handleSwitchToClinicalMonitoring },
    { key: 'safety_audits', label: 'Safety Audits', icon: ShieldAlert, onClick: handleSwitchToSafetyAudits },
    // Admin-only on purpose: showing a reviewer the judge's heldout scores is
    // how a heldout set stops meaning anything (see GET /judge/report).
    { key: 'judge_agreement', label: 'Judge agreement', icon: Gauge, onClick: handleSwitchToJudgeAgreement },
    // What the judge finds across REAL calls (FEATURE_JUDGE_AT_VOLUME; the
    // panel itself explains the gate when it is shut).
    { key: 'judge_volume', label: 'Judge at volume', icon: TrendingUp, onClick: handleSwitchToJudgeVolume },
    { key: 'organizations', label: 'Organizations', icon: Building2, onClick: handleSwitchToOrganizations },
    { key: 'care_map', label: 'Escalation care map', icon: MapPinned, onClick: handleSwitchToCareMap },
    // Dark until FEATURE_ED_TRANSITIONS is on for this environment.
    ...(edTransitionsEnabled
      ? [
          {
            key: 'followup_destinations' as typeof view,
            label: 'Follow-up destinations',
            icon: Building2,
            onClick: handleSwitchToFollowupDestinations,
          },
        ]
      : []),
    // Close the loop: dark until FEATURE_EHR_FHIR is on for this environment.
    ...(ehrConnectionsEnabled
      ? [{ key: 'ehr_connections' as typeof view, label: 'EHR connections', icon: Building2, onClick: handleSwitchToEhrConnections }]
      : []),
    // Weekly investigator report: dark until FEATURE_WEEKLY_INVESTIGATOR_REPORT is on.
    ...(investigatorReportEnabled
      ? [{ key: 'investigators' as typeof view, label: 'Investigators', icon: GraduationCap, onClick: handleSwitchToInvestigators }]
      : []),
    // Tester workflow: dark until FEATURE_TESTER_WORKFLOW is on.
    ...(testerWorkflowEnabled
      ? [{ key: 'tester_results' as typeof view, label: 'Tester results', icon: Gauge, onClick: handleSwitchToTesterResults }]
      : []),
    { key: 'protocol_controls', label: 'Protocol controls', icon: PauseOctagon, onClick: handleSwitchToProtocolControls },
  ];

  return (
    <div className="cc-root">
      <PageShell narrow>
        <PageHeader eyebrow="MedComm · Admin Console" title="Admin" sub={t('admin.subtitle')} />

        {/* Error state — shown at the top so a failed save in any section is visible */}
        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{t('common.error')}</p>
              <p className="break-words">{error}</p>
            </div>
            <button type="button" onClick={() => setError(null)} className="shrink-0 text-sm font-semibold underline hover:no-underline">
              Dismiss
            </button>
          </div>
        )}

        {/* KPI strip */}
        <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <KpiCard
            eyebrow="Conversation"
            value={`${AVG_CONVERSATION_TIME_MINUTES} min`}
            label="Average conversation time"
            accent="var(--cc-sky-deep)"
            icon={<Clock size={17} />}
            delay={0.02}
          />
          <KpiCard
            eyebrow="Outbound"
            value={(metrics?.totalOutboundMessages || 0).toLocaleString()}
            label="Messages sent"
            accent="var(--cc-lavender-deep)"
            icon={<MessageSquare size={17} />}
            delay={0.06}
          />
          <KpiCard
            eyebrow="Care team"
            value={(metrics?.escalationsNeedingReview || 0).toLocaleString()}
            label="Escalations to review"
            accent="var(--cc-red)"
            icon={<Siren size={17} />}
            delay={0.1}
            onClick={() => {
              window.history.pushState({}, '', '/escalations');
              window.dispatchEvent(new PopStateEvent('popstate'));
            }}
          />
        </div>

        {/* ED pilot program (R1 N-03): always visible while any org with ED patients has an empty ED roster */}
        <EdRosterGateBanner />

        {/* Settings the server ignores because their name is wrong (a pasted space, a typo). Hidden when all names are fine. */}
        <SettingNameBanner />

        {/* Outreach kill switch — always visible: one press stops every automated call and text */}
        <OutreachKillSwitch onChoosePatients={handleSwitchToProtocolControls} refreshKey={view === 'protocol_controls' ? 1 : 0} />

        {/* On-Call Clinicians — lives on the main console (formerly Settings) */}
        {renderOnCallClinicians()}
        {/* ED pilot program: the ED department roster (ED alerts page only this list) */}
        <EdOnCallRosterCard />
        {/* Nurse line (FEATURE_NURSE_LIVE_CALLS): numbers that take live calls. Hidden when off. */}
        <NurseLineNumbersCard />
        {renderTransferNumbers()}

        {/* Console sections */}
        <div className="mb-6 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Admin sections">
          {TABS.map((tab) => {
            const active = view === tab.key;
            const Icon = tab.icon;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={tab.onClick}
                className="cc-chip"
                style={{ padding: '8px 13px', fontSize: 14 }}
              >
                <Icon size={15} />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* All transcripts view */}
        {view === 'all_transcripts' && (
          <div className="space-y-4">
            <div className="cc-card p-5">
              {/* CC-4: call SID lookup — paste a SID from Slack/logs, jump to the call */}
              <p className="cc-eyebrow mb-2">Find a call by SID</p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  placeholder="Paste a call SID (e.g. CA…) to find the call"
                  value={callSidLookup}
                  onChange={(e) => {
                    setCallSidLookup(e.target.value);
                    if (callSidLookupError) setCallSidLookupError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCallSidLookup();
                  }}
                  spellCheck={false}
                  aria-label="Call SID"
                  className="cc-mono min-w-0 flex-1 basis-72 rounded-xl bg-white px-4 py-2.5 text-sm sm:max-w-md"
                  style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                />
                <button
                  type="button"
                  onClick={() => void handleCallSidLookup()}
                  disabled={!callSidLookup.trim() || callSidLookupBusy}
                  className="cc-btn shrink-0"
                >
                  {callSidLookupBusy ? 'Looking up…' : 'Find call'}
                </button>
              </div>
              {callSidLookupError && (
                <div className="cc-banner cc-banner--error mt-3" role="alert">{callSidLookupError}</div>
              )}
            </div>

            <div className="cc-card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
                <div className="min-w-0">
                  <h2 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>Audit</h2>
                  <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                    Review recent transcript sessions and drill into the underlying patient context when needed.
                  </p>
                </div>
                <div className="relative w-full sm:w-[380px]">
                  <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" style={{ color: 'var(--cc-ink-soft)' }} />
                  <input
                    type="text"
                    placeholder="Search transcripts by patient name, phone, or conversation ID..."
                    value={transcriptSearchQuery}
                    onChange={(e) => setTranscriptSearchQuery(e.target.value)}
                    aria-label="Search transcripts"
                    className="w-full rounded-xl bg-white py-2.5 pl-10 pr-4 text-sm"
                    style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                  />
                </div>
              </div>

              {loadingAllTranscripts ? (
                <div className="p-8">
                  <Spinner />
                </div>
              ) : filteredTranscripts.length === 0 ? (
                <div className="cc-empty">
                  <FileSearch size={24} style={{ color: 'var(--cc-ink-faint)' }} />
                  <strong>No transcripts found.</strong>
                </div>
              ) : (
                <div>
                  {filteredTranscripts.map((tr, idx) => (
                    <button
                      key={tr.id}
                      onClick={() => handleTranscriptSummaryClick(tr)}
                      className="flex min-h-[64px] w-full items-center justify-between gap-3 px-5 py-3 text-left transition-colors hover:bg-[rgba(230,241,251,0.55)]"
                      style={{ borderTop: idx === 0 ? undefined : '1px solid var(--cc-line)' }}
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium" style={{ color: 'var(--cc-slate)' }}>
                          {tr.patient
                            ? `${tr.patient.firstName || ''} ${tr.patient.lastName || ''}`.trim() || tr.patient.phone
                            : 'Unknown Patient'}
                        </p>
                        <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                          {tr.messageCount} messages • {formatRelativeTime(tr.updatedAt)} •{' '}
                          {tr.createdByUserId ? 'linked to user' : 'automated/legacy'}
                        </p>
                      </div>
                      <ChevronRight size={18} className="shrink-0" style={{ color: 'var(--cc-ink-faint)' }} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {view === 'clinical_monitoring' && <ClinicalMonitoringTab />}

        {view === 'safety_audits' && <SafetyAuditsTab />}
        {view === 'judge_agreement' && <JudgeAgreementPanel />}
        {view === 'judge_volume' && <JudgeVolumePanel />}

        {view === 'organizations' && <OrganizationsTab />}

        {view === 'care_map' && <CareMapTab />}

        {view === 'followup_destinations' && edTransitionsEnabled && <FollowupDestinationsTab />}
        {view === 'ehr_connections' && ehrConnectionsEnabled && <EhrConnectionsTab />}
        {view === 'investigators' && investigatorReportEnabled && <InvestigatorsTab />}
        {view === 'tester_results' && testerWorkflowEnabled && <TesterResultsTab />}

        {view === 'protocol_controls' && <ProtocolControlsTab />}

        {/* Users view */}
        {view === 'users' && (
          <div>
            {/* Success Message */}
            {roleChangeSuccess && (
              <div className="cc-banner cc-banner--ok mb-4" role="status">
                <Check size={17} className="mt-0.5 shrink-0" />
                <p className="font-medium">{roleChangeSuccess}</p>
              </div>
            )}

            {renderRoleChangeModal()}

            {/* Loading State */}
            {loading ? (
              <div className="cc-card p-8">
                <Spinner />
              </div>
            ) : (
              /* Users Table */
              <div className="cc-card overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4" style={{ borderBottom: '1px solid var(--cc-line)' }}>
                  <h2 className="cc-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--cc-slate)' }}>
                    {t('admin.registeredUsers')}{' '}
                    <span className="cc-mono text-sm font-medium" style={{ color: 'var(--cc-ink-soft)' }}>({filteredUsers.length})</span>
                  </h2>
                  <div className="relative w-full sm:w-[340px]">
                    <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" style={{ color: 'var(--cc-ink-soft)' }} />
                    <input
                      type="text"
                      placeholder={t('admin.searchUsers')}
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      aria-label={t('admin.searchUsers')}
                      className="w-full rounded-xl bg-white py-2.5 pl-10 pr-4 text-sm"
                      style={{ border: '1px solid var(--cc-line-strong)', color: 'var(--cc-ink)' }}
                    />
                  </div>
                </div>

                {filteredUsers.length === 0 ? (
                  <div className="cc-empty">
                    <UsersIcon size={24} style={{ color: 'var(--cc-ink-faint)' }} />
                    <strong>{searchQuery ? t('admin.noUsersFound') : t('admin.noUsers')}</strong>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full">
                      <thead style={{ background: '#f8fafc', borderBottom: '1px solid var(--cc-line)' }}>
                        <tr>
                          {[t('admin.user'), t('admin.role'), t('admin.lastActive'), t('admin.joined')].map((h) => (
                            <th key={h} className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--cc-ink-soft)' }}>
                              {h}
                            </th>
                          ))}
                          <th className="px-5 py-3 text-right text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--cc-ink-soft)' }}>
                            {t('admin.actions')}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredUsers.map((user, idx) => (
                          <tr
                            key={user.id}
                            className="transition-colors hover:bg-[rgba(230,241,251,0.55)]"
                            style={{ borderTop: idx === 0 ? undefined : '1px solid var(--cc-line)' }}
                          >
                            <td className="px-5 py-3.5">
                              <div className="flex items-center gap-3">
                                <div
                                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold"
                                  style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}
                                >
                                  {user.name.charAt(0).toUpperCase()}
                                </div>
                                <div className="min-w-0">
                                  <p className="truncate font-medium" style={{ color: 'var(--cc-slate)' }}>{user.name}</p>
                                  <p className="truncate text-sm" style={{ color: 'var(--cc-ink-soft)' }}>{user.email}</p>
                                </div>
                              </div>
                            </td>
                            <td className="px-5 py-3.5">
                              <div className="flex items-center gap-1.5">
                                <RolePill role={user.role} />
                                {user.id !== currentUserId && (
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setRoleChangeUser(user);
                                    }}
                                    className="rounded-lg p-2 transition-colors hover:bg-[var(--cc-sky-bg)] hover:text-[var(--cc-sky-deeper)]"
                                    style={{ color: 'var(--cc-ink-soft)' }}
                                    title={t('admin.changeRole')}
                                    aria-label={`${t('admin.changeRole')}: ${user.name}`}
                                  >
                                    <ArrowLeftRight size={15} />
                                  </button>
                                )}
                              </div>
                            </td>
                            <td className="cc-mono whitespace-nowrap px-5 py-3.5 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                              {user.lastLogin ? formatRelativeTime(user.lastLogin) : 'Never'}
                            </td>
                            <td className="cc-mono whitespace-nowrap px-5 py-3.5 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                              {new Date(user.createdAt).toLocaleDateString()}
                            </td>
                            <td className="px-5 py-3.5 text-right">
                              <button onClick={() => handleUserClick(user)} className="cc-btn cc-btn--sm">
                                <Eye size={15} />
                                {t('admin.viewSessions')}
                              </button>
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
        )}
      </PageShell>
    </div>
  );
}
