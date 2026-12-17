import { useState } from 'react';
import {
  Calendar,
  Phone,
  ClipboardList,
  AlertTriangle,
  Pill,
  Check,
  Clock,
} from 'lucide-react';
import type { Action } from '../../pages/FeedPage';
import { toast } from 'sonner';

type ActionType = Action['type'];

const actionConfig: Record<
  ActionType,
  { icon: typeof Calendar; colorClass: string; bgClass: string; doneText: string }
> = {
  schedule: {
    icon: Calendar,
    colorClass: 'text-blue-600',
    bgClass: 'bg-blue-50 border border-blue-100 hover:bg-blue-100',
    doneText: 'Scheduled',
  },
  call: {
    icon: Phone,
    colorClass: 'text-emerald-600',
    bgClass: 'bg-emerald-50 border border-emerald-100 hover:bg-emerald-100',
    doneText: 'Call scheduled',
  },
  review: {
    icon: ClipboardList,
    colorClass: 'text-amber-600',
    bgClass: 'bg-amber-50 border border-amber-100 hover:bg-amber-100',
    doneText: 'Sent for review',
  },
  urgent: {
    icon: AlertTriangle,
    colorClass: 'text-rose-600',
    bgClass: 'bg-rose-50 border border-rose-100 hover:bg-rose-100',
    doneText: 'Flagged',
  },
  refill: {
    icon: Pill,
    colorClass: 'text-indigo-600',
    bgClass: 'bg-indigo-50 border border-indigo-100 hover:bg-indigo-100',
    doneText: 'Refill requested',
  },
};

const timeSlots = [
  'Today, 2:00 PM',
  'Today, 4:30 PM',
  'Tomorrow, 9:00 AM',
  'Tomorrow, 11:30 AM',
  'Tomorrow, 2:00 PM',
  'In 2 days, 10:00 AM',
  'In 3 days, 1:00 PM',
  'Next week, Monday 9:00 AM',
];

const urgencyOptions = [
  { label: 'Immediate', description: 'Notify physician right now' },
  { label: 'Within 2 hours', description: 'Flag for next available review' },
  { label: 'End of day', description: 'Include in daily summary' },
];

const reviewDestinations = [
  { label: 'Primary care physician', description: 'Send to assigned PCP' },
  { label: 'Specialist', description: 'Route to relevant specialist' },
  { label: 'Care team lead', description: 'Escalate to team supervisor' },
];

const refillOptions = [
  { label: 'Standard 30-day refill', description: 'Regular prescription renewal' },
  { label: '90-day refill', description: 'Extended supply with mail order' },
  { label: 'Prior authorization needed', description: 'Requires insurance approval first' },
];

interface DialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (selection: string) => void;
  label: string;
}

interface ReviewInteractionDialogProps {
  open: boolean;
  onClose: () => void;
  patientName?: string;
  interactionDetails?: {
    interactionId?: string;
    status?: string;
    channel?: string;
    startedAt?: Date;
    completedAt?: Date;
    transcriptId?: string | null;
    patientId?: string;
  };
}

interface ReviewEscalationDialogProps {
  open: boolean;
  onClose: () => void;
  patientName?: string;
  escalationDetails?: {
    escalationId?: string;
    level?: 'moderate' | 'urgent' | 'emergency';
    reason?: string;
    status?: string;
    createdAt?: Date;
    patientId?: string;
  };
}

function ReviewInteractionDialog({
  open,
  onClose,
  patientName,
  interactionDetails,
}: ReviewInteractionDialogProps) {
  if (!open) return null;

  const formatTime = (date?: Date) => {
    if (!date) return 'N/A';
    return new Date(date).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  };

  const getStatusDisplay = () => {
    const status = interactionDetails?.status;
    if (status === 'patient_unreachable') {
      return {
        title: 'Patient Unreachable',
        description: 'The patient could not be reached during this interaction.',
        color: 'text-yellow-700',
        bgColor: 'bg-yellow-50',
      };
    } else if (status === 'completed') {
      return {
        title: 'Call Completed',
        description: 'The interaction was successfully completed.',
        color: 'text-green-700',
        bgColor: 'bg-green-50',
      };
    } else {
      return {
        title: status && typeof status === 'string' ? status.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()) : 'Status Unknown',
        description: 'Review the interaction details below.',
        color: 'text-gray-700',
        bgColor: 'bg-gray-50',
      };
    }
  };

  const statusDisplay = getStatusDisplay();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50"
        onClick={onClose}
      />

      {/* Dialog */}
      <div className="relative bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-2">
          Interaction Review
          {patientName && ` - ${patientName}`}
        </h3>

        {/* Status Badge */}
        <div className={`${statusDisplay.bgColor} rounded-lg p-3 mb-4`}>
          <div className={`text-sm font-medium ${statusDisplay.color} mb-1`}>
            {statusDisplay.title}
          </div>
          <div className="text-xs text-gray-600">
            {statusDisplay.description}
          </div>
        </div>

        {/* Interaction Details */}
        <div className="space-y-3 mb-4">
          {interactionDetails?.channel && (
            <div>
              <span className="text-xs text-gray-500 font-medium">Channel:</span>
              <span className="text-sm text-gray-900 ml-2 capitalize">
                {interactionDetails.channel}
              </span>
            </div>
          )}
          {interactionDetails?.startedAt && (
            <div>
              <span className="text-xs text-gray-500 font-medium">Started:</span>
              <span className="text-sm text-gray-900 ml-2">
                {formatTime(interactionDetails.startedAt)}
              </span>
            </div>
          )}
          {interactionDetails?.completedAt && (
            <div>
              <span className="text-xs text-gray-500 font-medium">Completed:</span>
              <span className="text-sm text-gray-900 ml-2">
                {formatTime(interactionDetails.completedAt)}
              </span>
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 hover:text-gray-900 transition-colors"
          >
            Close
          </button>
          {interactionDetails?.patientId && (
            <a
              href={`/patient/${interactionDetails.patientId}`}
              className="px-4 py-2 text-sm font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              View Patient & Transcripts
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

function ReviewEscalationDialog({
  open,
  onClose,
  patientName,
  escalationDetails,
}: ReviewEscalationDialogProps) {
  if (!open) return null;

  const formatTime = (date?: Date) => {
    if (!date) return 'N/A';
    return new Date(date).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  };

  const getLevelDisplay = () => {
    const level = escalationDetails?.level;
    if (level === 'emergency') {
      return {
        title: 'Emergency Escalation',
        description: 'This escalation requires immediate attention.',
        color: 'text-red-700',
        bgColor: 'bg-red-50',
      };
    } else if (level === 'urgent') {
      return {
        title: 'Urgent Escalation',
        description: 'This escalation should be addressed promptly.',
        color: 'text-orange-700',
        bgColor: 'bg-orange-50',
      };
    } else if (level === 'moderate') {
      return {
        title: 'Moderate Escalation',
        description: 'This escalation requires review when available.',
        color: 'text-yellow-700',
        bgColor: 'bg-yellow-50',
      };
    } else {
      return {
        title: 'Escalation',
        description: 'Review the escalation details below.',
        color: 'text-gray-700',
        bgColor: 'bg-gray-50',
      };
    }
  };

  const levelDisplay = getLevelDisplay();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50"
        onClick={onClose}
      />

      {/* Dialog */}
      <div className="relative bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-2">
          Escalation Review
          {patientName && ` - ${patientName}`}
        </h3>

        {/* Level Badge */}
        <div className={`${levelDisplay.bgColor} rounded-lg p-3 mb-4`}>
          <div className={`text-sm font-medium ${levelDisplay.color} mb-1`}>
            {levelDisplay.title}
          </div>
          <div className="text-xs text-gray-600">
            {levelDisplay.description}
          </div>
        </div>

        {/* Escalation Details */}
        <div className="space-y-3 mb-4">
          {escalationDetails?.reason && (
            <div>
              <span className="text-xs text-gray-500 font-medium">Reason:</span>
              <p className="text-sm text-gray-900 mt-1">
                {escalationDetails.reason}
              </p>
            </div>
          )}
          {escalationDetails?.status && (
            <div>
              <span className="text-xs text-gray-500 font-medium">Status:</span>
              <span className="text-sm text-gray-900 ml-2 capitalize">
                {escalationDetails.status.replace(/_/g, ' ')}
              </span>
            </div>
          )}
          {escalationDetails?.createdAt && (
            <div>
              <span className="text-xs text-gray-500 font-medium">Created:</span>
              <span className="text-sm text-gray-900 ml-2">
                {formatTime(escalationDetails.createdAt)}
              </span>
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 hover:text-gray-900 transition-colors"
          >
            Close
          </button>
          {escalationDetails?.patientId && (
            <a
              href={`/patient/${escalationDetails.patientId}`}
              className="px-4 py-2 text-sm font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              View Patient & Transcripts
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

function ActionDialog({
  open,
  onClose,
  onConfirm,
  label,
  type,
}: DialogProps & { type: ActionType }) {
  const [selected, setSelected] = useState<string | null>(null);

  if (!open) return null;

  const getOptions = () => {
    switch (type) {
      case 'schedule':
      case 'call':
        return timeSlots.slice(0, type === 'call' ? 6 : 8).map(slot => ({
          label: slot,
          description: '',
          icon: type === 'schedule' ? Clock : Phone,
        }));
      case 'urgent':
        return urgencyOptions.map(opt => ({ ...opt, icon: null }));
      case 'review':
        return reviewDestinations.map(opt => ({ ...opt, icon: null }));
      case 'refill':
        return refillOptions.map(opt => ({ ...opt, icon: null }));
    }
  };

  const options = getOptions();
  const isSimpleList = type === 'schedule' || type === 'call';

  const getTitle = () => {
    switch (type) {
      case 'schedule':
        return label;
      case 'call':
        return label;
      case 'urgent':
        return label;
      case 'review':
        return label;
      case 'refill':
        return label;
    }
  };

  const getDescription = () => {
    switch (type) {
      case 'schedule':
        return 'Select a time slot for this appointment.';
      case 'call':
        return 'When should this call be scheduled?';
      case 'urgent':
        return 'How urgently should this be flagged?';
      case 'review':
        return 'Who should this be sent to for review?';
      case 'refill':
        return 'Select the refill type for this prescription.';
    }
  };

  const getConfirmText = () => {
    switch (type) {
      case 'schedule':
        return 'Confirm';
      case 'call':
        return 'Schedule call';
      case 'urgent':
        return 'Flag now';
      case 'review':
        return 'Send for review';
      case 'refill':
        return 'Request refill';
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50"
        onClick={onClose}
      />

      {/* Dialog */}
      <div className="relative bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-2">{getTitle()}</h3>
        <p className="text-sm text-gray-600 mb-4">{getDescription()}</p>

        <div className={`flex flex-col gap-1.5 ${isSimpleList ? 'max-h-64 overflow-y-auto' : ''} mb-4`}>
          {options.map((opt) => (
            <button
              key={opt.label}
              type="button"
              onClick={() => setSelected(opt.label)}
              className={`flex items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors cursor-pointer ${selected === opt.label
                ? 'bg-blue-50 ring-1 ring-blue-500/30'
                : 'hover:bg-gray-100'
                }`}
            >
              {opt.icon && <opt.icon className="h-3.5 w-3.5 shrink-0 text-gray-500 mt-0.5" />}
              <div className="flex-1 min-w-0">
                <span className={`text-sm font-medium block ${selected === opt.label ? 'text-blue-700' : 'text-gray-900'}`}>
                  {opt.label}
                </span>
                {opt.description && (
                  <span className="text-xs text-gray-500 block mt-0.5">{opt.description}</span>
                )}
              </div>
            </button>
          ))}
        </div>

        <div className="flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 hover:text-gray-900 transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!selected}
            onClick={() => selected && onConfirm(selected)}
            className={`px-4 py-2 text-sm font-medium rounded-lg transition-colors ${selected
              ? `${actionConfig[type].bgClass} ${actionConfig[type].colorClass}`
              : 'bg-gray-200 text-gray-400 cursor-not-allowed'
              }`}
          >
            {getConfirmText()}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ActionLink({
  label,
  type,
  href,
  patientName,
  interactionDetails,
  escalationDetails,
}: {
  label: string;
  type: ActionType;
  href: string;
  patientName?: string;
  interactionDetails?: {
    interactionId?: string;
    status?: string;
    channel?: string;
    startedAt?: Date;
    completedAt?: Date;
    transcriptId?: string | null;
    patientId?: string;
  };
  escalationDetails?: {
    escalationId?: string;
    level?: 'moderate' | 'urgent' | 'emergency';
    reason?: string;
    status?: string;
    createdAt?: Date;
    patientId?: string;
  };
}) {
  const [done, setDone] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const config = actionConfig[type];
  const Icon = config.icon;

  const handleConfirm = (selection: string) => {
    setDialogOpen(false);
    setDone(true);
    toast.success(`${config.doneText}`, {
      description: `${label} ${patientName ? `for ${patientName}` : ''}: ${selection}`,
    });
  };

  if (done) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md bg-blue-50 px-3 py-1.5 text-sm font-medium text-blue-700 transition-all">
        <Check className="h-3.5 w-3.5" />
        {config.doneText}
      </span>
    );
  }

  // Determine which dialog to use
  const useInteractionReviewDialog = interactionDetails && (type === 'review' || type === 'urgent');
  const useEscalationReviewDialog = escalationDetails && (type === 'review' || type === 'urgent');

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (useInteractionReviewDialog || useEscalationReviewDialog) {
            setReviewDialogOpen(true);
          } else {
            setDialogOpen(true);
          }
        }}
        className={`inline-flex items-center gap-1.5 rounded-md ${config.bgClass} px-3 py-1.5 text-sm font-medium ${config.colorClass} transition-all cursor-pointer`}
      >
        <Icon className="h-3.5 w-3.5" />
        {label}
      </button>

      {useInteractionReviewDialog ? (
        <ReviewInteractionDialog
          open={reviewDialogOpen}
          onClose={() => setReviewDialogOpen(false)}
          patientName={patientName}
          interactionDetails={interactionDetails}
        />
      ) : useEscalationReviewDialog ? (
        <ReviewEscalationDialog
          open={reviewDialogOpen}
          onClose={() => setReviewDialogOpen(false)}
          patientName={patientName}
          escalationDetails={escalationDetails}
        />
      ) : (
        <ActionDialog
          label={label}
          type={type}
          open={dialogOpen}
          onClose={() => setDialogOpen(false)}
          onConfirm={handleConfirm}
        />
      )}
    </>
  );
}
