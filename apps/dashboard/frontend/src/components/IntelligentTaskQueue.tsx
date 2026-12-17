import React, { useState, useEffect } from 'react';
import { 
  getDashboardQueues,
  getQueueSummary,
  type QueueItem,
  type QueueItemType,
  type QueueItemPriority,
  type QueuesResponse,
  type QueueCountsSummary,
} from '../api';

interface IntelligentTaskQueueProps {
  onPatientClick?: (patientId: string) => void;
  maxItems?: number;
}

export default function IntelligentTaskQueue({
  onPatientClick,
  maxItems = 10,
}: IntelligentTaskQueueProps) {
  const [queues, setQueues] = useState<QueuesResponse | null>(null);
  const [summary, setSummary] = useState<QueueCountsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'all' | QueueItemType>('all');
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    loadQueues();
    // Set up auto-refresh every 2 minutes
    const interval = setInterval(loadQueues, 120000);
    return () => clearInterval(interval);
  }, []);

  async function loadQueues() {
    try {
      setRefreshing(true);
      const [queuesData, summaryData] = await Promise.all([
        getDashboardQueues(),
        getQueueSummary(),
      ]);
      setQueues(queuesData);
      setSummary(summaryData);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load queues');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  function getDisplayItems(): QueueItem[] {
    if (!queues) return [];
    
    if (activeTab === 'all') {
      return queues.combined.slice(0, maxItems);
    }
    
    const categoryMap: Record<QueueItemType, string> = {
      escalation: 'escalations',
      unreachable: 'unreachable',
      due_item: 'due_items',
      low_score: 'low_score',
    };
    
    const category = categoryMap[activeTab];
    return (queues.queues[category]?.items || []).slice(0, maxItems);
  }

  const items = getDisplayItems();

  if (loading) {
    return (
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 h-full flex flex-col">
        <div className="px-5 py-4 border-b border-gray-100">
          <div className="h-5 bg-gray-200 rounded w-40 animate-pulse"></div>
          <div className="h-4 bg-gray-200 rounded w-56 mt-2 animate-pulse"></div>
        </div>
        <div className="p-5 flex-1 space-y-4">
          {[1, 2, 3].map(i => (
            <div key={i} className="h-20 bg-gray-100 rounded-lg animate-pulse"></div>
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 h-full flex flex-col">
        <div className="px-5 py-4 border-b border-gray-100">
          <h3 className="text-lg font-semibold text-gray-900">Task Queue</h3>
        </div>
        <div className="p-5 flex-1 flex items-center justify-center">
          <div className="text-center">
            <p className="text-red-600 text-sm">{error}</p>
            <button
              onClick={loadQueues}
              className="mt-3 text-sm text-blue-600 hover:text-blue-700 font-medium"
            >
              Try Again
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 h-full flex flex-col">
      {/* Header with Summary Badges */}
      <div className="px-5 py-4 border-b border-gray-100">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-lg font-semibold text-gray-900">Intelligent Task Queue</h3>
            <p className="text-sm text-gray-500 mt-0.5">Prioritized by clinical risk</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={loadQueues}
              disabled={refreshing}
              className="p-1.5 text-gray-400 hover:text-gray-600 transition-colors"
              title="Refresh"
            >
              <svg className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </button>
          </div>
        </div>

        {/* Summary Badges */}
        {summary && summary.total > 0 && (
          <div className="flex flex-wrap gap-2 mt-3">
            {summary.escalations > 0 && (
              <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-red-100 text-red-700">
                {summary.escalations} Escalation{summary.escalations > 1 ? 's' : ''}
              </span>
            )}
            {summary.unreachable > 0 && (
              <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-yellow-100 text-yellow-700">
                {summary.unreachable} Unreachable
              </span>
            )}
            {summary.dueItems > 0 && (
              <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-blue-100 text-blue-700">
                {summary.dueItems} Due Item{summary.dueItems > 1 ? 's' : ''}
              </span>
            )}
            {summary.lowScore > 0 && (
              <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-700">
                {summary.lowScore} Follow-up{summary.lowScore > 1 ? 's' : ''}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Tab Filters */}
      <div className="px-5 py-2 border-b border-gray-100 flex gap-1 overflow-x-auto">
        <TabButton 
          active={activeTab === 'all'} 
          onClick={() => setActiveTab('all')}
          count={summary?.total || 0}
        >
          All
        </TabButton>
        <TabButton 
          active={activeTab === 'escalation'} 
          onClick={() => setActiveTab('escalation')}
          count={summary?.escalations || 0}
          color="red"
        >
          Escalations
        </TabButton>
        <TabButton 
          active={activeTab === 'unreachable'} 
          onClick={() => setActiveTab('unreachable')}
          count={summary?.unreachable || 0}
          color="yellow"
        >
          Unreachable
        </TabButton>
        <TabButton 
          active={activeTab === 'due_item'} 
          onClick={() => setActiveTab('due_item')}
          count={summary?.dueItems || 0}
          color="blue"
        >
          Due Items
        </TabButton>
        <TabButton 
          active={activeTab === 'low_score'} 
          onClick={() => setActiveTab('low_score')}
          count={summary?.lowScore || 0}
          color="orange"
        >
          Follow-ups
        </TabButton>
      </div>

      {/* Task List */}
      <div className="flex-1 overflow-y-auto">
        {items.length === 0 ? (
          <div className="p-8 text-center">
            <svg className="mx-auto h-10 w-10 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
            </svg>
            <p className="mt-2 text-sm text-gray-500">No tasks in this queue</p>
          </div>
        ) : (
          <ul className="divide-y divide-gray-50">
            {items.map(item => (
              <TaskItem 
                key={item.id} 
                item={item}
                onClick={() => onPatientClick?.(item.patientId)}
              />
            ))}
          </ul>
        )}
      </div>

      {/* Footer */}
      {items.length > 0 && (
        <div className="px-5 py-3 border-t border-gray-100">
          <button className="w-full py-2 text-sm text-gray-600 hover:text-gray-800 hover:bg-gray-50 rounded-lg transition-colors font-medium">
            View All {summary?.total || 0} Tasks
          </button>
        </div>
      )}
    </div>
  );
}

// Sub-components

interface TabButtonProps {
  active: boolean;
  onClick: () => void;
  count: number;
  color?: 'red' | 'yellow' | 'blue' | 'orange';
  children: React.ReactNode;
}

function TabButton({ active, onClick, count, color, children }: TabButtonProps) {
  const baseClasses = "px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap";
  const activeClasses = "bg-gray-900 text-white";
  const inactiveClasses = "text-gray-600 hover:bg-gray-100";

  return (
    <button
      onClick={onClick}
      className={`${baseClasses} ${active ? activeClasses : inactiveClasses}`}
    >
      {children}
      {count > 0 && (
        <span className={`ml-1.5 ${active ? 'text-gray-300' : 'text-gray-400'}`}>
          {count}
        </span>
      )}
    </button>
  );
}

interface TaskItemProps {
  item: QueueItem;
  onClick?: () => void;
}

function TaskItem({ item, onClick }: TaskItemProps) {
  const priorityConfig: Record<QueueItemPriority, { color: string; bg: string; icon: React.ReactNode }> = {
    urgent: {
      color: 'text-red-600',
      bg: 'bg-red-100',
      icon: (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      ),
    },
    high: {
      color: 'text-orange-600',
      bg: 'bg-orange-100',
      icon: (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      ),
    },
    medium: {
      color: 'text-yellow-600',
      bg: 'bg-yellow-100',
      icon: (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      ),
    },
    low: {
      color: 'text-blue-600',
      bg: 'bg-blue-100',
      icon: (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      ),
    },
  };

  const typeLabels: Record<QueueItemType, string> = {
    escalation: 'Escalation',
    unreachable: 'Unreachable',
    due_item: 'Due Item',
    low_score: 'Follow-up',
  };

  const config = priorityConfig[item.priority];

  return (
    <li
      onClick={onClick}
      className="px-5 py-3.5 hover:bg-gray-50 cursor-pointer transition-colors"
    >
      <div className="flex items-start gap-3">
        <div className={`p-2 rounded-lg ${config.bg} ${config.color} mt-0.5`}>
          {config.icon}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-gray-900 truncate">
              {item.patientName || 'Unknown Patient'}
            </span>
            <PriorityBadge priority={item.priority} />
          </div>
          <p className="text-sm font-medium text-gray-700 mt-0.5">{item.title}</p>
          <p className="text-xs text-gray-500 mt-1 line-clamp-2">{item.description}</p>
          <div className="flex items-center gap-3 mt-2">
            <span className="text-xs text-gray-400">
              {typeLabels[item.type]}
            </span>
            <span className="text-xs text-gray-400">
              {formatRelativeTime(item.createdAt)}
            </span>
          </div>
        </div>
        <svg className="w-4 h-4 text-gray-300 mt-1 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
        </svg>
      </div>
    </li>
  );
}

function PriorityBadge({ priority }: { priority: QueueItemPriority }) {
  const colors: Record<QueueItemPriority, string> = {
    urgent: 'bg-red-100 text-red-700 border-red-200',
    high: 'bg-orange-100 text-orange-700 border-orange-200',
    medium: 'bg-yellow-100 text-yellow-700 border-yellow-200',
    low: 'bg-blue-100 text-blue-700 border-blue-200',
  };

  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-full border ${colors[priority]}`}>
      {priority.toUpperCase()}
    </span>
  );
}

function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}
