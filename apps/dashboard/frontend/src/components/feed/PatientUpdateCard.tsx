import { useState, useEffect } from 'react';
import { getTranscript, rescheduleTouchpoint, skipTouchpoint } from '../../api';
import {
  Clock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  User,
  Phone,
  FileText,
  AlertTriangle,
  Calendar,
  Stethoscope,
  StickyNote,
  Check,
  FileSearch,
} from 'lucide-react';
import type { PatientUpdate } from '../../pages/FeedPage';
import { ActionLink } from './ActionLink';
import { toast } from 'sonner';
import PatientProtocolTimeline from '../protocols/PatientProtocolTimeline';

function timeAgo(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function formatDate(date: any): string {
  if (!date) return 'N/A';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return 'N/A';

  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const levelBadgeStyles: Record<string, string> = {
  emergency: 'bg-[#EF4444] text-white',
  urgent: 'bg-[#BBBAD9] text-white',
  moderate: 'bg-[#A7CFF2] text-white',
};

export function PatientUpdateCard({
  update,
  onReviewed,
  onRefresh,
}: {
  update: PatientUpdate;
  onReviewed?: (id: string) => void;
  onRefresh?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<'overview' | 'transcripts' | 'assessment' | 'protocols'>('overview');
  const [dismissed, setDismissed] = useState(false);
  const [transcriptMessages, setTranscriptMessages] = useState<any[]>([]);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [showFullTranscript, setShowFullTranscript] = useState(false);

  // Reschedule / cancel state
  const [isRescheduling, setIsRescheduling] = useState(false);
  const [rescheduleTime, setRescheduleTime] = useState('');
  const [touchpointActionInProgress, setTouchpointActionInProgress] = useState(false);

  const handleReschedule = async () => {
    const tpId = update.nextCheckIn?.touchpointId;
    if (!tpId || !rescheduleTime) {
      toast.error('Please select a new time');
      return;
    }
    try {
      setTouchpointActionInProgress(true);
      await rescheduleTouchpoint(tpId, new Date(rescheduleTime).toISOString());
      toast.success('Touchpoint rescheduled');
      setIsRescheduling(false);
      setRescheduleTime('');
      onRefresh?.();
    } catch {
      toast.error('Failed to reschedule');
    } finally {
      setTouchpointActionInProgress(false);
    }
  };

  const handleCancelTouchpoint = async () => {
    const tpId = update.nextCheckIn?.touchpointId;
    if (!tpId) return;
    try {
      setTouchpointActionInProgress(true);
      await skipTouchpoint(tpId, 'Cancelled from feed');
      toast.success('Touchpoint cancelled');
      onRefresh?.();
    } catch {
      toast.error('Failed to cancel');
    } finally {
      setTouchpointActionInProgress(false);
    }
  };

  useEffect(() => {
    if (expanded && activeTab === 'transcripts' && update.patientId && transcriptMessages.length === 0) {
      loadTranscript();
    }
  }, [expanded, activeTab, update.patientId, transcriptMessages.length]);

  const loadTranscript = async () => {
    if (!update.patientId) return;
    setLoadingTranscript(true);
    try {
      const data: any = await getTranscript(update.patientId);
      setTranscriptMessages(data.messages || []);
    } catch (err) {
      console.error('Failed to load transcript:', err);
    } finally {
      setLoadingTranscript(false);
    }
  };

  if (dismissed) {
    return (
      <div className="flex items-center gap-3 rounded-lg bg-gray-100 px-5 py-4 text-gray-600 text-sm">
        <CheckCircle2 className="h-4 w-4 text-emerald-600" />
        <span>
          <span className="font-medium text-gray-900">{update.patientName}</span> &mdash; marked as reviewed
        </span>
        <button
          type="button"
          onClick={() => {
            setDismissed(false);
            onReviewed?.('');
          }}
          className="ml-auto text-xs text-gray-600 hover:text-gray-900 transition-colors cursor-pointer"
        >
          Undo
        </button>
      </div>
    );
  }

  const isUrgent = update.priority === 'urgent';
  const isAttention = update.priority === 'attention';

  // ─── URGENT / ATTENTION CARD Logic ───
  if (isUrgent || isAttention) {
    const level = update.escalationLevel || (isUrgent ? 'urgent' : 'moderate');
    const accentColor = isUrgent ? '#EF4444' : '#F59E0B'; // Red vs Yellow (Amber-500)

    // Severity-specific left border color (matches dashboard EscalationWidget)
    const levelBorderColor: Record<string, string> = {
      emergency: '#EF4444',
      urgent: '#F59E0B',
      moderate: '#BBBAD9',
    };
    const leftBorderColor = levelBorderColor[level] || accentColor;

    // Use escalation reason if available, otherwise use summary, but filter out generic messages
    let escalationReason = update.escalationReason || update.summary || 'Escalation flagged for review';

    if (escalationReason === 'Interaction completed' || escalationReason === 'Patient is all set') {
      escalationReason = 'Escalation flagged for review (No specific reason provided)';
    }

    const escalationDate = update.escalationCreatedAt
      ? formatDate(new Date(update.escalationCreatedAt))
      : formatDate(update.timestamp);

    // Build next check-in label for escalation cards too
    const escNextCheckInLabel = (() => {
      if (!update.nextCheckIn?.scheduledAt) return null;
      const d = new Date(update.nextCheckIn.scheduledAt);
      const now = new Date();
      const diffMs = d.getTime() - now.getTime();
      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
      const channelLabel = update.nextCheckIn.channel === 'call' ? '📞 Call' : '💬 SMS';
      const purposeLabel = (update.nextCheckIn.purpose || 'check-in')
        .replace(/_/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase());

      let whenLabel: string;
      if (diffDays < 0) whenLabel = 'Overdue';
      else if (diffDays === 0) whenLabel = 'Today';
      else if (diffDays === 1) whenLabel = 'Tomorrow';
      else whenLabel = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

      const timeLabel = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      return `${channelLabel} · ${purposeLabel} · ${whenLabel} at ${timeLabel}`;
    })();

    return (
      <article
        onClick={() => setExpanded(!expanded)}
        className="group relative flex flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm transition-all hover:shadow-md cursor-pointer"
        style={{ borderLeftWidth: '4px', borderLeftColor: leftBorderColor }}
      >
        {/* Top Bar */}
        <div
          className="px-6 py-3 flex items-center justify-between text-white"
          style={{ backgroundColor: accentColor }}
        >
          <div className="flex items-center gap-4">
            <div className="flex flex-col">
              <div className="flex items-center gap-2">
                <h3 className="font-bold text-lg leading-tight m-0 text-white">{update.patientName}</h3>
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide ${levelBadgeStyles[level] || 'bg-white/20 text-white'}`}>
                  {level === 'emergency' ? 'Emergency' : level === 'urgent' ? 'Urgent' : 'Moderate'}
                </span>
              </div>
              <div className="flex items-center gap-2 text-white/90 text-xs font-medium uppercase tracking-wider">
                <span>SN: {update.mrn}</span>
                <span>&bull;</span>
                <span>Last checked: {timeAgo(update.timestamp)}</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {expanded ? <ChevronUp className="h-5 w-5" /> : <ChevronDown className="h-5 w-5" />}
          </div>
        </div>

        {/* Main Body — Two Column */}
        <div className="flex flex-col md:flex-row">
          {/* Left: Escalation Info */}
          <div className="flex-1 px-8 py-8 space-y-6 min-w-0">
            {/* Escalation Reason */}
            <div>
              <div className="flex items-center gap-2 mb-3">
                <AlertTriangle className={`h-5 w-5 ${isUrgent ? 'text-red-500' : 'text-amber-500'} shrink-0`} />
                <span className={`text-[11px] font-black ${isUrgent ? 'text-red-500' : 'text-amber-500'} uppercase tracking-[0.15em]`}>
                  {isUrgent ? 'Escalation Reason' : 'Alert'}
                </span>
              </div>
              <p className="text-xl md:text-2xl font-semibold text-gray-900 leading-snug">
                {escalationReason}
              </p>
              <p className="text-sm text-slate-400 mt-2">{escalationDate}</p>
            </div>

            {/* Next check-in badge on escalation cards with reschedule/cancel */}
            {escNextCheckInLabel && (
              <div className="flex items-center gap-3 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 w-fit" onClick={(e) => e.stopPropagation()}>
                <Clock className="h-3.5 w-3.5 text-slate-500 shrink-0" />
                {isRescheduling ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="datetime-local"
                      value={rescheduleTime}
                      onChange={(e) => setRescheduleTime(e.target.value)}
                      className="text-xs border border-slate-300 rounded px-2 py-1"
                    />
                    <button
                      type="button"
                      onClick={handleReschedule}
                      disabled={touchpointActionInProgress}
                      className="text-xs font-semibold text-emerald-700 hover:underline disabled:opacity-50"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsRescheduling(false)}
                      className="text-xs text-slate-500 hover:underline"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    <span className="text-sm font-medium text-slate-600">Next: {escNextCheckInLabel}</span>
                    {update.nextCheckIn?.touchpointId && (
                      <div className="flex items-center gap-2 ml-1 border-l border-slate-300 pl-2">
                        <button
                          type="button"
                          onClick={() => {
                            setIsRescheduling(true);
                            const d = new Date(update.nextCheckIn!.scheduledAt);
                            setRescheduleTime(d.toISOString().slice(0, 16));
                          }}
                          disabled={touchpointActionInProgress}
                          className="text-xs font-medium text-slate-500 hover:text-slate-700 transition-colors disabled:opacity-50"
                        >
                          Reschedule
                        </button>
                        <button
                          type="button"
                          onClick={handleCancelTouchpoint}
                          disabled={touchpointActionInProgress}
                          className="text-xs font-medium text-[#EF4444]/70 hover:text-[#EF4444] transition-colors disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Patient Complaint */}
            {update.clinicalSummary && (
              <div className="pt-6 border-t border-gray-100">
                <div className="flex items-center gap-2 mb-3">
                  <FileText className="h-5 w-5 text-slate-400 shrink-0" />
                  <span className="text-[11px] font-black text-slate-400 uppercase tracking-[0.15em]">Patient Complaint</span>
                </div>
                <p className="text-base md:text-lg text-slate-600 leading-relaxed">
                  {typeof update.clinicalSummary === 'string' ? update.clinicalSummary : ''}
                </p>
              </div>
            )}
          </div>

          {/* Right: Action Buttons */}
          <div className="md:w-64 lg:w-72 px-6 py-8 md:border-l border-t md:border-t-0 border-gray-100 flex flex-col gap-3 shrink-0">
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-[0.15em] mb-1">Suggested Actions</span>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toast.success('PCP notification sent', { description: `Notified PCP about ${update.patientName}` });
              }}
              className="w-full flex items-center gap-3 px-4 py-3 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 transition-colors cursor-pointer shadow-sm"
            >
              <Phone className="h-4 w-4 shrink-0" />
              Notify PCP
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toast.success('Labs scheduled', { description: `Scheduled labs for ${update.patientName}` });
              }}
              className="w-full flex items-center gap-3 px-4 py-3 rounded-lg bg-white border border-emerald-200 text-emerald-700 text-sm font-semibold hover:bg-emerald-50 transition-colors cursor-pointer"
            >
              <Stethoscope className="h-4 w-4 shrink-0" />
              Schedule Labs
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toast.success('Note drafted', { description: `Draft note created for ${update.patientName}` });
              }}
              className="w-full flex items-center gap-3 px-4 py-3 rounded-lg bg-white border border-gray-200 text-gray-700 text-sm font-semibold hover:bg-gray-50 transition-colors cursor-pointer"
            >
              <StickyNote className="h-4 w-4 shrink-0" />
              Draft a Note
            </button>

            <div className="mt-auto pt-4 border-t border-gray-100">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setDismissed(true);
                  onReviewed?.(update.id);
                  toast.success('Marked as reviewed', {
                    description: `${update.patientName}'s update has been reviewed.`,
                  });
                }}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-lg border-2 border-emerald-500 text-emerald-600 text-sm font-bold hover:bg-emerald-50 transition-colors cursor-pointer"
              >
                <Check className="h-4 w-4" />
                Mark Reviewed
              </button>
            </div>
          </div>
        </div>

        {/* Dropdown Content */}
        {expanded && (
          <div className="border-t border-gray-100 bg-gray-50/50 animate-in slide-in-from-top-2 duration-200" onClick={(e) => e.stopPropagation()}>
            {/* Internal Tabs */}
            <div className="flex border-b border-gray-100 bg-white">
              <button
                onClick={() => setActiveTab('overview')}
                className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'overview' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
              >
                Overview
              </button>
              <button
                onClick={() => setActiveTab('transcripts')}
                className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'transcripts' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
              >
                Transcripts
              </button>
              <button
                onClick={() => setActiveTab('assessment')}
                className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'assessment' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
              >
                AI Assessment
              </button>
              <button
                onClick={() => setActiveTab('protocols')}
                className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'protocols' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
              >
                Protocols
              </button>
            </div>

            <div className="p-6">
              {activeTab === 'protocols' && (
                <PatientProtocolTimeline patientId={update.patientId || ''} />
              )}
              {activeTab === 'overview' && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
                  {/* Demographics */}
                  <div className="flex flex-col gap-4">
                    <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest flex items-center gap-2">
                      <User className="h-3 w-3" />
                      Demographics
                    </h4>
                    <div className="space-y-3">
                      <div className="flex items-center gap-3">
                        <div className="bg-gray-100 p-2 rounded">
                          <Clock className="h-4 w-4 text-gray-500" />
                        </div>
                        <div>
                          <p className="text-[10px] text-gray-400 font-bold uppercase">DOB / Age</p>
                          <p className="text-sm font-semibold text-gray-900">{update.dob || 'N/A'} ({update.age}y)</p>
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <div className="bg-gray-100 p-2 rounded">
                          <Phone className="h-4 w-4 text-gray-500" />
                        </div>
                        <div>
                          <p className="text-[10px] text-gray-400 font-bold uppercase">Phone</p>
                          <p className="text-sm font-semibold text-gray-900">{update.phone}</p>
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <div className="bg-gray-100 p-2 rounded">
                          <FileText className="h-4 w-4 text-gray-500" />
                        </div>
                        <div>
                          <p className="text-[10px] text-gray-400 font-bold uppercase">Provider</p>
                          <p className="text-sm font-semibold text-gray-900">{update.provider}</p>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Interaction Timeline */}
                  <div className="col-span-1 md:col-span-2 flex flex-col gap-4">
                    <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest flex items-center gap-2">
                      <Clock className="h-3 w-3" />
                      Timeline of Interactions
                    </h4>
                    <div className="relative pl-4 space-y-6 before:absolute before:left-0 before:top-2 before:bottom-2 before:w-0.5 before:bg-gray-200">
                      {update.history.length > 0 ? (
                        update.history.map((entry, i) => (
                          <div key={i} className="relative">
                            <div className={`absolute -left-[21px] top-1.5 h-3 w-3 rounded-full border-2 border-white bg-emerald-500 shadow-sm`} />
                            <div>
                              <p className="text-[10px] font-bold text-gray-400 uppercase">{entry.date}</p>
                              <p className="text-sm font-bold text-gray-900">{entry.event}</p>
                              <p className="text-xs text-gray-600 mt-1">{entry.details}</p>
                            </div>
                          </div>
                        ))
                      ) : (
                        <p className="text-sm text-gray-500 italic">No historical data available.</p>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'transcripts' && (
                <div className="space-y-6">
                  <div className="bg-white border border-gray-100 rounded-xl p-5 shadow-sm">
                    <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest mb-4 flex items-center gap-2">
                      <FileText className="h-3 w-3" />
                      Current Interaction
                    </h4>
                    {update.transcriptId ? (
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-sm font-semibold text-gray-900">Interaction Summary Available</p>
                          <p className="text-xs text-gray-500 mt-1">Full transcript recorded on {formatDate(update.timestamp)}</p>
                        </div>
                        <button
                          onClick={() => toast.info('Accessing call...', { description: `Loading transcript for ${update.patientName}` })}
                          className="flex items-center gap-2 bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-bold hover:bg-emerald-700 transition-all shadow-sm"
                        >
                          <Phone className="h-4 w-4" />
                          Access Call
                        </button>
                      </div>
                    ) : (
                      <p className="text-sm text-gray-500 italic">No transcript available for the current interaction.</p>
                    )}
                  </div>

                  <div className="space-y-4">
                    <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest flex items-center gap-2">
                      <Clock className="h-3 w-3" />
                      Past Calls
                    </h4>
                    <div className="grid grid-cols-1 gap-2">
                      {update.historicalTranscripts && update.historicalTranscripts.length > 0 ? (
                        update.historicalTranscripts.map((t, idx) => (
                          <div key={t.id || idx} className="flex items-center justify-between bg-white border border-gray-100 p-3 rounded-lg hover:border-emerald-200 transition-colors cursor-pointer group">
                            <div className="flex items-center gap-3">
                              <div className="bg-gray-50 p-2 rounded-full text-gray-400 group-hover:bg-emerald-50 group-hover:text-emerald-500 transition-colors">
                                <Phone className="h-4 w-4" />
                              </div>
                              <div>
                                <p className="text-sm font-medium text-gray-700">Call on {t.startedAt ? new Date(t.startedAt).toLocaleDateString() : 'N/A'}</p>
                                <p className="text-[10px] text-gray-400 uppercase font-bold">{t.startedAt ? new Date(t.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'N/A'}</p>
                              </div>
                            </div>
                            <ChevronDown className="h-4 w-4 text-gray-300 group-hover:text-emerald-500 transition-colors" />
                          </div>
                        ))
                      ) : (
                        <p className="text-sm text-gray-500 italic">No historical calls found.</p>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'assessment' && (
                <div className="space-y-6">
                  <div>
                    <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest mb-4 flex items-center gap-2">
                      <Stethoscope className="h-3 w-3" />
                      AI Summarized Assessment
                    </h4>
                    {update.clinicalSummary ? (
                      <div className="bg-emerald-50/30 border border-emerald-100 rounded-xl p-6 relative">
                        <div className="prose prose-sm max-w-none text-gray-700 leading-relaxed">
                          {typeof update.clinicalSummary === 'string'
                            ? update.clinicalSummary.split('\n').map((line, i) => (
                              <p key={i} className="mb-2 last:mb-0">{line}</p>
                            ))
                            : <p className="mb-2">{String(update.clinicalSummary)}</p>
                          }
                        </div>
                        <div className="absolute right-4 top-4">
                          <StickyNote className="h-5 w-5 text-emerald-200" />
                        </div>
                      </div>
                    ) : (
                      <div className="py-12 text-center text-gray-400 italic bg-white rounded-xl border border-dashed border-gray-200">
                        AI is still processing the detailed assessment for this interaction.
                      </div>
                    )}
                  </div>

                  <div className="flex justify-end">
                    <button
                      onClick={() => toast.success('Assessment copied to clipboard')}
                      className="text-xs font-bold text-emerald-600 hover:text-emerald-700 flex items-center gap-1"
                    >
                      <FileText className="h-3 w-3" />
                      Copy to Clinician Note
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Actions Footer */}
            <div className="px-6 pb-6 pt-2 border-t border-gray-100 flex items-center justify-between">
              <div className="flex flex-wrap gap-3">
                {update.actions.map(action => (
                  <ActionLink
                    key={action.href}
                    label={action.label}
                    type={action.type}
                    href={action.href}
                    patientName={update.patientName}
                    interactionDetails={update.interactionStatus ? {
                      interactionId: update.id,
                      status: update.interactionStatus,
                      channel: update.interactionChannel,
                      startedAt: update.interactionStartedAt,
                      completedAt: update.interactionCompletedAt,
                      transcriptId: update.transcriptId,
                      patientId: update.patientId,
                    } : undefined}
                    escalationDetails={update.escalationLevel ? {
                      escalationId: update.escalationId,
                      level: update.escalationLevel,
                      reason: update.escalationReason,
                      status: update.escalationStatus,
                      createdAt: update.escalationCreatedAt,
                      patientId: update.patientId,
                    } : undefined}
                  />
                ))}
              </div>
            </div>
          </div>
        )}
      </article>
    );
  }

  // ─── GREEN / NORMAL CARD ───
  const nextInteraction = update.timestamp
    ? `Last check-in: ${formatDate(update.timestamp)}`
    : 'No recent interaction';

  // Build next check-in label from protocol data
  const nextCheckInLabel = (() => {
    if (!update.nextCheckIn?.scheduledAt) return null;
    const d = new Date(update.nextCheckIn.scheduledAt);
    const now = new Date();
    const diffMs = d.getTime() - now.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    const channelLabel = update.nextCheckIn.channel === 'call' ? '📞 Call' : '💬 SMS';
    const purposeLabel = (update.nextCheckIn.purpose || 'check-in')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());

    let whenLabel: string;
    if (diffDays < 0) {
      whenLabel = 'Overdue';
    } else if (diffDays === 0) {
      whenLabel = 'Today';
    } else if (diffDays === 1) {
      whenLabel = 'Tomorrow';
    } else {
      whenLabel = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    }

    const timeLabel = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `${channelLabel} · ${purposeLabel} · ${whenLabel} at ${timeLabel}`;
  })();

  return (
    <article
      onClick={() => setExpanded(!expanded)}
      className="group relative flex flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm transition-all hover:shadow-md cursor-pointer"
    >
      {/* Top Bar */}
      <div className="bg-emerald-600 px-6 py-3 flex items-center justify-between text-white">
        <div className="flex items-center gap-4">
          <div className="flex flex-col">
            <h3 className="font-bold text-lg leading-tight m-0 text-white">{update.patientName}</h3>
            <div className="flex items-center gap-2 text-white/90 text-xs font-medium uppercase tracking-wider">
              <span>SN: {update.mrn}</span>
              <span>&bull;</span>
              <span>{timeAgo(update.timestamp)}</span>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {expanded ? <ChevronUp className="h-5 w-5" /> : <ChevronDown className="h-5 w-5" />}
        </div>
      </div>

      {/* Compact Body */}
      <div className="px-6 py-5 flex items-center gap-5">
        <div className="flex items-center justify-center h-12 w-12 rounded-full bg-emerald-100 shrink-0">
          <CheckCircle2 className="h-7 w-7 text-emerald-600" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-lg font-semibold text-gray-900">On Schedule</p>
          <p className="text-sm text-slate-500 mt-0.5 flex items-center gap-2">
            <Calendar className="h-3.5 w-3.5 shrink-0" />
            {nextInteraction}
          </p>
          {nextCheckInLabel ? (
            <div className="mt-1.5 flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
              <Clock className="h-3.5 w-3.5 text-emerald-700 shrink-0" />
              {isRescheduling ? (
                <div className="flex items-center gap-2">
                  <input
                    type="datetime-local"
                    value={rescheduleTime}
                    onChange={(e) => setRescheduleTime(e.target.value)}
                    className="text-xs border border-slate-300 rounded px-2 py-1"
                  />
                  <button
                    type="button"
                    onClick={handleReschedule}
                    disabled={touchpointActionInProgress}
                    className="text-xs font-semibold text-emerald-700 hover:underline disabled:opacity-50"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsRescheduling(false)}
                    className="text-xs text-slate-500 hover:underline"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <>
                  <span className="text-sm text-emerald-700 font-medium">Next: {nextCheckInLabel}</span>
                  {update.nextCheckIn?.touchpointId && (
                    <div className="flex items-center gap-2 ml-1">
                      <button
                        type="button"
                        onClick={() => {
                          setIsRescheduling(true);
                          const d = new Date(update.nextCheckIn!.scheduledAt);
                          setRescheduleTime(d.toISOString().slice(0, 16));
                        }}
                        disabled={touchpointActionInProgress}
                        className="text-xs font-medium text-slate-400 hover:text-slate-600 transition-colors disabled:opacity-50"
                      >
                        Reschedule
                      </button>
                      <button
                        type="button"
                        onClick={handleCancelTouchpoint}
                        disabled={touchpointActionInProgress}
                        className="text-xs font-medium text-[#EF4444]/50 hover:text-[#EF4444] transition-colors disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-400 mt-1.5 italic">
              No upcoming check-ins scheduled
            </p>
          )}
        </div>
      </div>

      {/* Dropdown Content */}
      {expanded && (
        <div className="border-t border-gray-100 bg-gray-50/50 animate-in slide-in-from-top-2 duration-200" onClick={(e) => e.stopPropagation()}>
          {/* Internal Tabs */}
          <div className="flex border-b border-gray-100 bg-white">
            <button
              onClick={() => setActiveTab('overview')}
              className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'overview' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
            >
              Overview
            </button>
            <button
              onClick={() => setActiveTab('transcripts')}
              className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'transcripts' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
            >
              Transcripts
            </button>
            <button
              onClick={() => setActiveTab('assessment')}
              className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'assessment' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
            >
              AI Assessment
            </button>
            <button
              onClick={() => setActiveTab('protocols')}
              className={`px-6 py-3 text-sm font-bold transition-all border-b-2 ${activeTab === 'protocols' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
            >
              Protocols
            </button>
          </div>

          <div className="p-6">
            {activeTab === 'protocols' && (
              <PatientProtocolTimeline patientId={update.patientId || ''} />
            )}
            {activeTab === 'overview' && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
                {/* Demographics */}
                <div className="flex flex-col gap-4">
                  <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest flex items-center gap-2">
                    <User className="h-3 w-3" />
                    Demographics
                  </h4>
                  <div className="space-y-3">
                    <div className="flex items-center gap-3">
                      <div className="bg-gray-100 p-2 rounded">
                        <Clock className="h-4 w-4 text-gray-500" />
                      </div>
                      <div>
                        <p className="text-[10px] text-gray-400 font-bold uppercase">DOB / Age</p>
                        <p className="text-sm font-semibold text-gray-900">{update.dob || 'N/A'} ({update.age}y)</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="bg-gray-100 p-2 rounded">
                        <Phone className="h-4 w-4 text-gray-500" />
                      </div>
                      <div>
                        <p className="text-[10px] text-gray-400 font-bold uppercase">Phone</p>
                        <p className="text-sm font-semibold text-gray-900">{update.phone}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="bg-gray-100 p-2 rounded">
                        <FileText className="h-4 w-4 text-gray-500" />
                      </div>
                      <div>
                        <p className="text-[10px] text-gray-400 font-bold uppercase">Provider</p>
                        <p className="text-sm font-semibold text-gray-900">{update.provider}</p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Clinical Summary (in overview for green cards) */}
                <div className="col-span-1 md:col-span-2 flex flex-col gap-4">
                  <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest flex items-center gap-2">
                    <Clock className="h-3 w-3" />
                    Timeline of Interactions
                  </h4>
                  <div className="relative pl-4 space-y-6 before:absolute before:left-0 before:top-2 before:bottom-2 before:w-0.5 before:bg-gray-200">
                    {update.history.length > 0 ? (
                      update.history.map((entry, i) => (
                        <div key={i} className="relative">
                          <div className="absolute -left-[21px] top-1.5 h-3 w-3 rounded-full border-2 border-white bg-blue-500 shadow-sm" />
                          <div>
                            <p className="text-[10px] font-bold text-gray-400 uppercase">{entry.date}</p>
                            <p className="text-sm font-bold text-gray-900">{entry.event}</p>
                            <p className="text-xs text-gray-600 mt-1">{entry.details}</p>
                          </div>
                        </div>
                      ))
                    ) : (
                      <p className="text-sm text-gray-500 italic">No historical data available.</p>
                    )}
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'transcripts' && (
              <div className="space-y-6">
                <div className="bg-white border border-gray-100 rounded-xl p-5 shadow-sm">
                  <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest mb-4 flex items-center gap-2">
                    <FileText className="h-3 w-3" />
                    Current Interaction
                  </h4>
                  {loadingTranscript ? (
                    <div className="flex justify-center py-8">
                      <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-emerald-500"></div>
                    </div>
                  ) : transcriptMessages.length > 0 ? (
                    <div className="relative">
                      <div className={`space-y-4 overflow-hidden transition-all duration-500 ${showFullTranscript ? 'max-h-[2000px]' : 'max-h-[240px]'}`}>
                        {transcriptMessages.map((msg, idx) => (
                          <div key={msg.id || idx} className={`flex flex-col ${msg.direction === 'inbound' ? 'items-start' : 'items-end'}`}>
                            <div className={`max-w-[85%] rounded-2xl px-4 py-2 text-sm ${msg.direction === 'inbound'
                              ? 'bg-gray-100 text-gray-800 rounded-tl-none'
                              : 'bg-emerald-600 text-white rounded-tr-none'
                              }`}>
                              <p>{msg.body || msg.content}</p>
                            </div>
                            <span className="text-[10px] text-gray-400 mt-1 px-1">
                              {msg.direction === 'inbound' ? 'Patient' : 'Assistant'} • {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          </div>
                        ))}
                      </div>

                      {!showFullTranscript && transcriptMessages.length > 4 && (
                        <div className="absolute bottom-0 left-0 right-0 h-24 bg-gradient-to-t from-white to-transparent flex items-end justify-center pb-2">
                          <button
                            onClick={() => setShowFullTranscript(true)}
                            className="text-emerald-600 font-bold text-sm bg-white border border-emerald-100 px-4 py-1.5 rounded-full shadow-sm hover:bg-emerald-50 transition-colors"
                          >
                            Read more
                          </button>
                        </div>
                      )}

                      {showFullTranscript && (
                        <div className="flex justify-center mt-4">
                          <button
                            onClick={() => setShowFullTranscript(false)}
                            className="text-gray-400 font-bold text-sm hover:text-gray-600 transition-colors"
                          >
                            Show less
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-sm text-gray-500 italic">No transcript messages available for this interaction.</p>
                  )}
                </div>

                <div className="space-y-4">
                  <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest flex items-center gap-2">
                    <Clock className="h-3 w-3" />
                    Past Calls
                  </h4>
                  <div className="grid grid-cols-1 gap-2">
                    {update.historicalTranscripts && update.historicalTranscripts.length > 0 ? (
                      update.historicalTranscripts.map((t, idx) => (
                        <div key={t.id || idx} className="flex items-center justify-between bg-white border border-gray-100 p-3 rounded-lg hover:border-emerald-200 transition-colors cursor-pointer group">
                          <div className="flex items-center gap-3">
                            <div className="bg-gray-50 p-2 rounded-full text-gray-400 group-hover:bg-emerald-50 group-hover:text-emerald-500 transition-colors">
                              <Phone className="h-4 w-4" />
                            </div>
                            <div>
                              <p className="text-sm font-medium text-gray-700">Call on {t.startedAt ? new Date(t.startedAt).toLocaleDateString() : 'N/A'}</p>
                              <p className="text-[10px] text-gray-400 uppercase font-bold">{t.startedAt ? new Date(t.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'N/A'}</p>
                            </div>
                          </div>
                          <ChevronDown className="h-4 w-4 text-gray-300 group-hover:text-emerald-500 transition-colors" />
                        </div>
                      ))
                    ) : (
                      <p className="text-sm text-gray-500 italic">No historical calls found.</p>
                    )}
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'assessment' && (
              <div className="space-y-6">
                <div>
                  <h4 className="text-xs font-bold text-gray-400 uppercase tracking-widest mb-4 flex items-center gap-2">
                    <Stethoscope className="h-3 w-3" />
                    AI Summarized Assessment
                  </h4>
                  {update.clinicalSummary ? (
                    <div className="bg-emerald-50/30 border border-emerald-100 rounded-xl p-6 relative">
                      <div className="prose prose-sm max-w-none text-gray-700 leading-relaxed">
                        {typeof update.clinicalSummary === 'string'
                          ? update.clinicalSummary.split('\n').map((line, i) => (
                            <p key={i} className="mb-2 last:mb-0">{line}</p>
                          ))
                          : <p className="mb-2">{String(update.clinicalSummary)}</p>
                        }
                      </div>
                      <div className="absolute right-4 top-4">
                        <StickyNote className="h-5 w-5 text-emerald-200" />
                      </div>
                    </div>
                  ) : (
                    <div className="py-12 text-center text-gray-400 italic bg-white rounded-xl border border-dashed border-gray-200">
                      AI is still processing the detailed assessment for this interaction.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
