/**
 * Shared hook for protocol assignment across all UI paths.
 * Ensures consistent behavior: API call, toast notification, status update.
 */
import { useState } from 'react';
import { assignProtocolToPatient, api, type AssignProtocolResponse } from '../api';
import { toast } from 'sonner';

export interface AssignmentParams {
  patientId: string;
  templateId: string;
  startDate: string;
  language: 'en' | 'es';
  caregiverPhone?: string;
  caregiverName?: string;
  caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply';
  anchorType?: 'manual' | 'scheduled_visit' | 'lab_order' | 'immediate' | 'test';
  anchorDate?: string;
  anchorConfirmed?: boolean;
  executeImmediately?: boolean;
}

export interface AssignmentResult {
  success: boolean;
  response?: AssignProtocolResponse;
  error?: string;
}

export function getProtocolAssignmentStatus(status?: string | null): 'needs-journey' | 'assigned' {
  if (!status || status === 'Not Assigned') {
    return 'needs-journey';
  }
  return 'assigned';
}

export function useProtocolAssignment() {
  const [submitting, setSubmitting] = useState(false);

  const assign = async (params: AssignmentParams): Promise<AssignmentResult> => {
    if (submitting) return { success: false, error: 'Assignment already in progress' };

    try {
      setSubmitting(true);

      const isCTP =
        (params.anchorType && params.anchorType !== 'immediate') ||
        (params.anchorDate != null);

      const result = await assignProtocolToPatient(params.patientId, {
        templateId: params.templateId,
        startDate: params.startDate,
        language: params.language,
        caregiverPhone: params.caregiverPhone,
        caregiverName: params.caregiverName,
        caregiverMode: params.caregiverMode,
        ...(isCTP
          ? {
              anchorType: params.anchorType,
              anchorDate: params.anchorDate,
              anchorConfirmed: params.anchorConfirmed ?? true,
            }
          : {}),
        executeImmediately: params.executeImmediately,
      });

      // Update the patient status to reflect the assigned protocol
      if (result?.template?.name) {
        try {
          await api.updatePatient(params.patientId, { status: result.template.name.substring(0, 200) });
        } catch (e) {
          console.error('Failed to update patient status:', e);
        }
      }

      // Format the next touchpoint time for the toast
      const nextTp = result?.scheduledTouchpoints?.find((tp) => tp.status === 'pending');
      const timeInfo = nextTp?.scheduledAt
        ? `. Next ${nextTp.channel === 'call' ? 'call' : 'SMS'} scheduled for ${new Date(nextTp.scheduledAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
        : '';

      toast.success(`Journey assigned${timeInfo}`);

      return { success: true, response: result };
    } catch (err: any) {
      const errorMessage = err?.message || 'Failed to assign protocol';
      toast.error(errorMessage);
      return { success: false, error: errorMessage };
    } finally {
      setSubmitting(false);
    }
  };

  return { assign, submitting };
}
