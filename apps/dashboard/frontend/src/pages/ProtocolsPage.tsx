/**
 * Protocols Page Component
 * Manage protocol templates (presets and custom) and view patient protocol assignments
 */

import { useState, useEffect } from 'react';
import {
  getProtocolTemplates,
  deleteProtocolTemplate,
  type ProtocolTemplate,
} from '../api';
import CustomProtocolForm from '../components/CustomProtocolForm';

type TabType = 'templates' | 'assignments';

export default function ProtocolsPage() {
  const [activeTab, setActiveTab] = useState<TabType>('templates');
  const [templates, setTemplates] = useState<ProtocolTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [expandedTemplate, setExpandedTemplate] = useState<string | null>(null);

  useEffect(() => {
    loadTemplates();
  }, []);

  const loadTemplates = async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await getProtocolTemplates();
      // Combine presets and custom into a single array
      const allTemplates = [...(data.presets || []), ...(data.custom || [])];
      setTemplates(allTemplates);
    } catch (err) {
      console.error('Failed to load templates:', err);
      setError('Failed to load protocol templates');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteTemplate = async (templateId: string) => {
    if (!confirm('Are you sure you want to delete this protocol template?')) {
      return;
    }
    try {
      await deleteProtocolTemplate(templateId);
      setTemplates((prev) => prev.filter((t) => t.id !== templateId));
    } catch (err) {
      console.error('Failed to delete template:', err);
      alert('Failed to delete template');
    }
  };

  const presets = templates.filter((t) => t.type === 'preset');
  const customTemplates = templates.filter((t) => t.type !== 'preset');

  const getChannelBadge = (channel: string) => {
    switch (channel) {
      case 'call':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-purple-100 text-purple-700">
            📞 Call
          </span>
        );
      case 'sms':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-green-100 text-green-700">
            💬 SMS
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-700">
            {channel}
          </span>
        );
    }
  };

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-7xl mx-auto px-6 py-8">
        {/* Header */}
        <div className="flex items-center justify-between mb-8">
          <div>
            <h1 className="text-2xl font-semibold text-gray-900">
              Care Protocols
            </h1>
            <p className="text-sm text-gray-500 mt-1">
              Manage protocol templates and patient assignments
            </p>
          </div>
          <button
            onClick={() => setShowCreateForm(true)}
            className="inline-flex items-center px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors font-medium shadow-sm"
          >
            <svg
              className="w-5 h-5 mr-2"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
            Create Protocol
          </button>
        </div>

        {/* Tabs */}
        <div className="border-b border-gray-200 mb-6">
          <nav className="flex space-x-8">
            <button
              onClick={() => setActiveTab('templates')}
              className={`py-3 px-1 border-b-2 font-medium text-sm transition-colors ${activeTab === 'templates'
                  ? 'border-blue-500 text-blue-600'
                  : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
            >
              Protocol Templates
            </button>
            <button
              onClick={() => setActiveTab('assignments')}
              className={`py-3 px-1 border-b-2 font-medium text-sm transition-colors ${activeTab === 'assignments'
                  ? 'border-blue-500 text-blue-600'
                  : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
            >
              Patient Assignments
            </button>
          </nav>
        </div>

        {/* Content */}
        {activeTab === 'templates' && (
          <div className="space-y-8">
            {loading ? (
              <div className="flex items-center justify-center py-12">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
              </div>
            ) : error ? (
              <div className="bg-red-50 border border-red-200 rounded-lg p-4 text-red-700">
                {error}
                <button
                  onClick={loadTemplates}
                  className="ml-4 text-red-600 underline hover:no-underline"
                >
                  Retry
                </button>
              </div>
            ) : (
              <>
                {/* Preset Protocols */}
                <div>
                  <h2 className="text-lg font-semibold text-gray-900 mb-4">
                    Standard Protocols
                  </h2>
                  {presets.length === 0 ? (
                    <div className="bg-white rounded-lg border border-gray-200 p-6 text-center text-gray-500">
                      <p>No preset protocols available.</p>
                      <p className="text-sm mt-1">
                        Run the seed script to populate standard protocols.
                      </p>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                      {presets.map((template) => (
                        <div
                          key={template.id}
                          className="bg-white rounded-lg border border-gray-200 shadow-sm hover:shadow-md transition-shadow"
                        >
                          <div className="p-4">
                            <div className="flex items-start justify-between">
                              <div>
                                <h3 className="font-semibold text-gray-900">
                                  {template.name}
                                </h3>
                                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-700 mt-1">
                                  Preset
                                </span>
                              </div>
                            </div>
                            {template.description && (
                              <p className="text-sm text-gray-600 mt-2 line-clamp-2">
                                {template.description}
                              </p>
                            )}
                            {template.touchpoints &&
                              template.touchpoints.length > 0 && (
                                <div className="mt-3">
                                  <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">
                                    {template.touchpoints.length} Touchpoints
                                  </p>
                                  <div className="flex flex-wrap gap-1">
                                    {template.touchpoints
                                      .slice(0, 4)
                                      .map((tp, idx) => (
                                        <span
                                          key={idx}
                                          className="text-xs text-gray-500"
                                        >
                                          Day {tp.dayOffset}:{' '}
                                          {getChannelBadge(tp.channel)}
                                        </span>
                                      ))}
                                    {template.touchpoints.length > 4 && (
                                      <span className="text-xs text-gray-400">
                                        +{template.touchpoints.length - 4} more
                                      </span>
                                    )}
                                  </div>
                                </div>
                              )}
                          </div>
                          <div className="border-t border-gray-100 px-4 py-3 bg-gray-50 rounded-b-lg">
                            <button
                              onClick={() =>
                                setExpandedTemplate(
                                  expandedTemplate === template.id
                                    ? null
                                    : template.id
                                )
                              }
                              className="text-sm text-blue-600 hover:text-blue-700 font-medium"
                            >
                              {expandedTemplate === template.id
                                ? 'Hide Details'
                                : 'View Details'}
                            </button>
                          </div>
                          {expandedTemplate === template.id && (
                            <div className="px-4 pb-4 border-t border-gray-100">
                              <div className="mt-3 space-y-2">
                                {template.touchpoints?.map((tp, idx) => (
                                  <div
                                    key={idx}
                                    className="flex items-center gap-3 p-2 bg-gray-50 rounded"
                                  >
                                    <span className="text-sm font-medium text-gray-700 w-16">
                                      Day {tp.dayOffset}
                                    </span>
                                    {getChannelBadge(tp.channel)}
                                    {tp.checklistItems &&
                                      tp.checklistItems.length > 0 && (
                                        <span className="text-xs text-gray-500">
                                          {tp.checklistItems.length} checklist
                                          items
                                        </span>
                                      )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Custom Protocols */}
                <div>
                  <h2 className="text-lg font-semibold text-gray-900 mb-4">
                    Custom Protocols
                  </h2>
                  {customTemplates.length === 0 ? (
                    <div className="bg-white rounded-lg border border-dashed border-gray-300 p-6 text-center text-gray-500">
                      <svg
                        className="mx-auto h-12 w-12 text-gray-400"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1}
                          d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                        />
                      </svg>
                      <p className="mt-2">No custom protocols created yet.</p>
                      <button
                        onClick={() => setShowCreateForm(true)}
                        className="mt-3 text-sm text-blue-600 hover:text-blue-700 font-medium"
                      >
                        Create your first custom protocol
                      </button>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                      {customTemplates.map((template) => (
                        <div
                          key={template.id}
                          className="bg-white rounded-lg border border-gray-200 shadow-sm hover:shadow-md transition-shadow"
                        >
                          <div className="p-4">
                            <div className="flex items-start justify-between">
                              <h3 className="font-semibold text-gray-900">
                                {template.name}
                              </h3>
                              <button
                                onClick={() => handleDeleteTemplate(template.id)}
                                className="text-gray-400 hover:text-red-500 transition-colors"
                                title="Delete template"
                              >
                                <svg
                                  className="w-5 h-5"
                                  fill="none"
                                  viewBox="0 0 24 24"
                                  stroke="currentColor"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={2}
                                    d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                                  />
                                </svg>
                              </button>
                            </div>
                            {template.description && (
                              <p className="text-sm text-gray-600 mt-2 line-clamp-2">
                                {template.description}
                              </p>
                            )}
                            {template.touchpoints &&
                              template.touchpoints.length > 0 && (
                                <div className="mt-3">
                                  <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">
                                    {template.touchpoints.length} Touchpoints
                                  </p>
                                  <div className="flex flex-wrap gap-1">
                                    {template.touchpoints
                                      .slice(0, 3)
                                      .map((tp, idx) => (
                                        <span key={idx}>
                                          {getChannelBadge(tp.channel)}
                                        </span>
                                      ))}
                                  </div>
                                </div>
                              )}
                          </div>
                          <div className="border-t border-gray-100 px-4 py-3 bg-gray-50 rounded-b-lg flex justify-between">
                            <button
                              onClick={() =>
                                setExpandedTemplate(
                                  expandedTemplate === template.id
                                    ? null
                                    : template.id
                                )
                              }
                              className="text-sm text-blue-600 hover:text-blue-700 font-medium"
                            >
                              {expandedTemplate === template.id
                                ? 'Hide'
                                : 'Details'}
                            </button>
                            <span className="text-xs text-gray-400">
                              Created{' '}
                              {template.createdAt
                                ? new Date(template.createdAt).toLocaleDateString()
                                : 'recently'}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === 'assignments' && (
          <div className="bg-white rounded-lg border border-gray-200 p-6">
            <div className="text-center text-gray-500 py-8">
              <svg
                className="mx-auto h-12 w-12 text-gray-400"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1}
                  d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"
                />
              </svg>
              <p className="mt-3">Patient protocol assignments</p>
              <p className="text-sm text-gray-400 mt-1">
                View and manage protocols assigned to patients from their
                individual patient pages.
              </p>
              <button
                onClick={() => (window.location.href = '/')}
                className="mt-4 text-sm text-blue-600 hover:text-blue-700 font-medium"
              >
                Go to Patient Dashboard →
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Create Protocol Modal */}
      {showCreateForm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <CustomProtocolForm
            onCreated={(templateId) => {
              setShowCreateForm(false);
              loadTemplates();
            }}
            onCancel={() => setShowCreateForm(false)}
          />
        </div>
      )}
    </div>
  );
}

