import React, { useState } from 'react';
import {
  createProtocolTemplate,
  type ProtocolTouchpoint,
  type ChecklistItem,
} from '../api';

interface CustomProtocolFormProps {
  onCreated?: (templateId: string) => void;
  onCancel?: () => void;
}

// Standard checklist items available for selection
const AVAILABLE_CHECKLIST_ITEMS: ChecklistItem[] = [
  { key: 'weight_check', label: 'Daily weight collected', required: true },
  { key: 'symptom_review', label: 'Symptoms reviewed', required: true },
  { key: 'med_adherence', label: 'Medication adherence confirmed', required: true },
  { key: 'visit_confirmed', label: 'Follow-up visit confirmed', required: true },
  { key: 'education_delivered', label: 'Education provided', required: false },
  { key: 'escalation_check', label: 'Escalation assessed', required: false },
  { key: 'caregiver_informed', label: 'Caregiver notified', required: false },
];

interface TouchpointDraft {
  id: string;
  dayOffset: number;
  timeOfDay: 'morning' | 'afternoon' | 'evening';
  channel: 'call' | 'sms';
  purpose: string;
  checklistItems: string[]; // Just keys
  messageTemplate: string;
}

export default function CustomProtocolForm({
  onCreated,
  onCancel,
}: CustomProtocolFormProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  
  // Template details
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [defaultLanguage, setDefaultLanguage] = useState<'en' | 'es'>('en');
  const [caregiverMode, setCaregiverMode] = useState<'cc_only' | 'separate_thread' | 'proxy_reply' | ''>('');
  
  // Touchpoints
  const [touchpoints, setTouchpoints] = useState<TouchpointDraft[]>([
    createEmptyTouchpoint(0),
  ]);

  function createEmptyTouchpoint(dayOffset: number): TouchpointDraft {
    return {
      id: crypto.randomUUID(),
      dayOffset,
      timeOfDay: 'morning',
      channel: 'sms',
      purpose: 'check_in',
      checklistItems: [],
      messageTemplate: '',
    };
  }

  function addTouchpoint() {
    const lastDay = touchpoints.length > 0 
      ? Math.max(...touchpoints.map(t => t.dayOffset)) 
      : 0;
    setTouchpoints([...touchpoints, createEmptyTouchpoint(lastDay + 1)]);
  }

  function removeTouchpoint(id: string) {
    setTouchpoints(touchpoints.filter(t => t.id !== id));
  }

  function updateTouchpoint(id: string, updates: Partial<TouchpointDraft>) {
    setTouchpoints(touchpoints.map(t => 
      t.id === id ? { ...t, ...updates } : t
    ));
  }

  function toggleChecklistItem(touchpointId: string, itemKey: string) {
    const tp = touchpoints.find(t => t.id === touchpointId);
    if (!tp) return;

    const items = tp.checklistItems.includes(itemKey)
      ? tp.checklistItems.filter(k => k !== itemKey)
      : [...tp.checklistItems, itemKey];
    
    updateTouchpoint(touchpointId, { checklistItems: items });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    
    if (!name.trim()) {
      setError('Please enter a protocol name');
      return;
    }
    if (touchpoints.length === 0) {
      setError('Please add at least one touchpoint');
      return;
    }

    try {
      setSubmitting(true);
      setError(null);

      const touchpointsData = touchpoints.map((tp, idx) => ({
        dayOffset: tp.dayOffset,
        timeOfDay: tp.timeOfDay,
        channel: tp.channel,
        purpose: tp.purpose,
        checklistItems: tp.checklistItems.map(key => {
          const item = AVAILABLE_CHECKLIST_ITEMS.find(i => i.key === key);
          return item || { key, label: key, required: false };
        }),
        messageTemplate: tp.channel === 'sms' ? tp.messageTemplate : undefined,
        sortOrder: idx,
      }));

      const result = await createProtocolTemplate({
        name: name.trim(),
        description: description.trim() || undefined,
        defaultLanguage,
        caregiverMode: caregiverMode || undefined,
        touchpoints: touchpointsData,
      });

      onCreated?.(result.template.id);
    } catch (err) {
      setError('Failed to create protocol');
      console.error(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="bg-white rounded-lg shadow-lg max-w-3xl w-full max-h-[90vh] overflow-y-auto">
      <form onSubmit={handleSubmit}>
        {/* Header */}
        <div className="px-6 py-4 border-b border-gray-200">
          <h2 className="text-xl font-semibold text-gray-900">
            Create Custom Protocol
          </h2>
          <p className="text-sm text-gray-500 mt-1">
            Design a personalized care plan with custom touchpoints
          </p>
        </div>

        {/* Content */}
        <div className="px-6 py-4 space-y-6">
          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg">
              {error}
            </div>
          )}

          {/* Basic Info */}
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Protocol Name *
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g., Post-Surgery 2-Week Follow-up"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Description
              </label>
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Describe the purpose and goals of this protocol..."
                rows={2}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Default Language
                </label>
                <select
                  value={defaultLanguage}
                  onChange={(e) => setDefaultLanguage(e.target.value as 'en' | 'es')}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                >
                  <option value="en">English</option>
                  <option value="es">Spanish</option>
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Caregiver Mode
                </label>
                <select
                  value={caregiverMode}
                  onChange={(e) => setCaregiverMode(e.target.value as typeof caregiverMode)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                >
                  <option value="">None (patient only)</option>
                  <option value="cc_only">CC caregiver (receive copies)</option>
                  <option value="separate_thread">Separate caregiver check-ins</option>
                  <option value="proxy_reply">Caregiver can reply for patient</option>
                </select>
              </div>
            </div>
          </div>

          {/* Touchpoints */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-medium text-gray-700">
                Touchpoints ({touchpoints.length})
              </h3>
              <button
                type="button"
                onClick={addTouchpoint}
                className="text-sm text-blue-600 hover:text-blue-700 font-medium"
              >
                + Add Touchpoint
              </button>
            </div>

            <div className="space-y-4">
              {touchpoints.map((tp, idx) => (
                <TouchpointEditor
                  key={tp.id}
                  touchpoint={tp}
                  index={idx}
                  onUpdate={(updates) => updateTouchpoint(tp.id, updates)}
                  onRemove={() => removeTouchpoint(tp.id)}
                  onToggleChecklist={(key) => toggleChecklistItem(tp.id, key)}
                  canRemove={touchpoints.length > 1}
                />
              ))}
            </div>

            {touchpoints.length === 0 && (
              <div className="text-center py-8 text-gray-500 border-2 border-dashed border-gray-200 rounded-lg">
                <p>No touchpoints yet</p>
                <button
                  type="button"
                  onClick={addTouchpoint}
                  className="mt-2 text-blue-600 hover:text-blue-700 font-medium"
                >
                  Add your first touchpoint
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-200 bg-gray-50 flex justify-end space-x-3 rounded-b-lg">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 text-gray-700 hover:text-gray-900 font-medium"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="px-6 py-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {submitting ? 'Creating...' : 'Create Protocol'}
          </button>
        </div>
      </form>
    </div>
  );
}

// Sub-component for editing a single touchpoint
function TouchpointEditor({
  touchpoint,
  index,
  onUpdate,
  onRemove,
  onToggleChecklist,
  canRemove,
}: {
  touchpoint: TouchpointDraft;
  index: number;
  onUpdate: (updates: Partial<TouchpointDraft>) => void;
  onRemove: () => void;
  onToggleChecklist: (key: string) => void;
  canRemove: boolean;
}) {
  const [expanded, setExpanded] = useState(index === 0);

  return (
    <div className="border border-gray-200 rounded-lg overflow-hidden">
      {/* Header */}
      <div
        className="flex items-center justify-between px-4 py-3 bg-gray-50 cursor-pointer"
        onClick={() => setExpanded(!expanded)}
      >
        <div className="flex items-center space-x-3">
          <span className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium ${
            touchpoint.channel === 'call' 
              ? 'bg-purple-100 text-purple-700'
              : 'bg-green-100 text-green-700'
          }`}>
            {touchpoint.channel === 'call' ? 'C' : 'S'}
          </span>
          <div>
            <span className="font-medium text-gray-900">
              Day {touchpoint.dayOffset}
            </span>
            <span className="text-gray-500 ml-2">
              {touchpoint.timeOfDay} {touchpoint.channel}
            </span>
          </div>
        </div>
        <div className="flex items-center space-x-2">
          {canRemove && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              className="text-gray-400 hover:text-red-500 p-1"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
          <svg
            className={`w-5 h-5 text-gray-400 transition-transform ${expanded ? 'rotate-180' : ''}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </div>

      {/* Body */}
      {expanded && (
        <div className="px-4 py-4 space-y-4">
          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-gray-500 mb-1">Day</label>
              <input
                type="number"
                min="0"
                value={touchpoint.dayOffset}
                onChange={(e) => onUpdate({ dayOffset: parseInt(e.target.value) || 0 })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
              />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Time</label>
              <select
                value={touchpoint.timeOfDay}
                onChange={(e) => onUpdate({ timeOfDay: e.target.value as any })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
              >
                <option value="morning">Morning (9am)</option>
                <option value="afternoon">Afternoon (2pm)</option>
                <option value="evening">Evening (6pm)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Channel</label>
              <select
                value={touchpoint.channel}
                onChange={(e) => onUpdate({ channel: e.target.value as any })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
              >
                <option value="sms">SMS</option>
                <option value="call">Voice Call</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs text-gray-500 mb-1">Purpose</label>
            <input
              type="text"
              value={touchpoint.purpose}
              onChange={(e) => onUpdate({ purpose: e.target.value })}
              placeholder="e.g., weight_check, symptom_review"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
            />
          </div>

          {touchpoint.channel === 'sms' && (
            <div>
              <label className="block text-xs text-gray-500 mb-1">Message Template</label>
              <textarea
                value={touchpoint.messageTemplate}
                onChange={(e) => onUpdate({ messageTemplate: e.target.value })}
                placeholder="Enter the SMS message to send..."
                rows={2}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
              />
            </div>
          )}

          {touchpoint.channel === 'call' && (
            <div>
              <label className="block text-xs text-gray-500 mb-2">Checklist Items</label>
              <div className="space-y-2">
                {AVAILABLE_CHECKLIST_ITEMS.map((item) => (
                  <label
                    key={item.key}
                    className="flex items-center space-x-2 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={touchpoint.checklistItems.includes(item.key)}
                      onChange={() => onToggleChecklist(item.key)}
                      className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-sm text-gray-700">{item.label}</span>
                    {item.required && (
                      <span className="text-xs text-gray-400">(required)</span>
                    )}
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

