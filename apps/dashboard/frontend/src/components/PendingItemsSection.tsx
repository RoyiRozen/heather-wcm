/**
 * Pending Items Section Component
 * Shows labs, appointments, medication refills, and follow-up calls
 */

import { useEffect, useState } from 'react';
import { approveMedicationPendingItem, completePendingItem, fetchPendingItems } from '../api';

interface PendingItem {
  id: string;
  itemType:
    | 'lab'
    | 'appointment'
    | 'medication_refill'
    | 'follow_up_call'
    | 'add_medication'
    | 'confirm_fluid_limit'
    | string;
  description: string;
  dueDate?: string;
  status: 'pending' | 'completed' | 'overdue';
  completedAt?: string;
  createdAt: string;
}

interface PendingItemsSectionProps {
  patientId: string;
}

export default function PendingItemsSection({ patientId }: PendingItemsSectionProps) {
  const [items, setItems] = useState<PendingItem[]>([]);
  const [counts, setCounts] = useState({ pending: 0, completed: 0, overdue: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadPendingItems();
  }, [patientId]);

  const loadPendingItems = async () => {
    try {
      setLoading(true);
      const data = await fetchPendingItems(patientId);
      setItems((data.items as PendingItem[]) || []);
      setCounts(data.counts || { pending: 0, completed: 0, overdue: 0 });
      setError(null);
    } catch (err) {
      console.error('Error loading pending items:', err);
      setError('Failed to load pending items');
    } finally {
      setLoading(false);
    }
  };

  const handleCompleteItem = async (itemId: string) => {
    try {
      await completePendingItem(itemId);
      await loadPendingItems(); // Reload to get updated status
    } catch (err) {
      console.error('Error completing item:', err);
      alert('Failed to complete item');
    }
  };

  // ✓ on an add_medication item: approves the patient-reported medication onto
  // the med list and completes the item in one action.
  const handleApproveMedication = async (itemId: string) => {
    try {
      const result = await approveMedicationPendingItem(itemId);
      if (result.alreadyOnFile) {
        alert('That medication was already on file. The item has been closed.');
      }
      await loadPendingItems();
    } catch (err) {
      console.error('Error approving medication:', err);
      alert('Failed to add the medication');
    }
  };

  const getItemIcon = (type: string) => {
    switch (type) {
      case 'lab':
        return '🔬';
      case 'appointment':
        return '📅';
      case 'medication_refill':
        return '💊';
      case 'follow_up_call':
        return '📞';
      case 'add_medication':
        return '💊';
      case 'confirm_fluid_limit':
        return '💧';
      default:
        return '📋';
    }
  };

  const getItemTypeLabel = (type: string) => {
    return type.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'pending':
        return 'bg-yellow-100 text-yellow-800';
      case 'completed':
        return 'bg-green-100 text-green-800';
      case 'overdue':
        return 'bg-red-100 text-red-800';
      default:
        return 'bg-gray-100 text-gray-800';
    }
  };

  if (loading) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Pending Items</h3>
        <div className="flex items-center justify-center py-8">
          <div className="text-gray-500">Loading pending items...</div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Pending Items</h3>
        <div className="text-red-600">{error}</div>
      </div>
    );
  }

  // Group items by type
  const itemsByType = items.reduce((acc, item) => {
    if (!acc[item.itemType]) {
      acc[item.itemType] = [];
    }
    acc[item.itemType].push(item);
    return acc;
  }, {} as Record<string, PendingItem[]>);

  return (
    <div className="card">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold">Pending Items</h3>
        <div className="flex items-center gap-3 text-sm">
          <span className="text-yellow-600 font-medium">{counts.pending} Pending</span>
          {counts.overdue > 0 && (
            <span className="text-red-600 font-medium">{counts.overdue} Overdue</span>
          )}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="text-gray-500 text-center py-8">
          No pending items
        </div>
      ) : (
        <div className="space-y-4">
          {Object.entries(itemsByType).map(([type, typeItems]) => (
            <div key={type} className="border rounded-lg p-4">
              <h4 className="font-semibold flex items-center gap-2 mb-3">
                <span className="text-2xl">{getItemIcon(type)}</span>
                <span>{getItemTypeLabel(type)}</span>
                <span className="ml-auto text-sm font-normal text-gray-600">
                  {typeItems.filter(i => i.status === 'pending' || i.status === 'overdue').length} pending
                </span>
              </h4>

              <ul className="space-y-2">
                {typeItems.map((item) => {
                  const dueDate = item.dueDate ? new Date(item.dueDate) : null;
                  const isOverdue = dueDate && dueDate < new Date() && item.status === 'pending';

                  return (
                    <li
                      key={item.id}
                      className={`flex items-start justify-between p-3 rounded-lg ${
                        item.status === 'completed' ? 'bg-gray-50 opacity-60' : 'bg-white border'
                      } ${isOverdue ? 'border-red-300' : ''}`}
                    >
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          {item.status === 'completed' && (
                            <span className="text-green-600">✓</span>
                          )}
                          <span className={item.status === 'completed' ? 'line-through text-gray-600' : ''}>
                            {item.description}
                          </span>
                        </div>

                        <div className="flex items-center gap-3 mt-1 text-xs text-gray-600">
                          {dueDate && (
                            <span className={isOverdue ? 'text-red-600 font-medium' : ''}>
                              Due: {dueDate.toLocaleDateString()}
                              {isOverdue && ' (Overdue)'}
                            </span>
                          )}
                          <span
                            className={`px-2 py-0.5 rounded-full text-xs font-medium ${getStatusBadge(item.status)}`}
                          >
                            {item.status}
                          </span>
                        </div>

                        {item.completedAt && (
                          <div className="text-xs text-gray-500 mt-1">
                            Completed: {new Date(item.completedAt).toLocaleDateString()}
                          </div>
                        )}
                      </div>

                      {item.status === 'pending' && item.itemType === 'add_medication' && (
                        <div className="ml-4 flex flex-col gap-1">
                          <button
                            onClick={() => handleApproveMedication(item.id)}
                            className="px-3 py-1 text-sm bg-green-600 text-white rounded hover:bg-green-700 transition-colors"
                            title="Add this medication to the patient's list"
                          >
                            ✓ Add to med list
                          </button>
                          <button
                            onClick={() => handleCompleteItem(item.id)}
                            className="px-3 py-1 text-xs text-gray-600 border rounded hover:bg-gray-50 transition-colors"
                            title="Close without adding"
                          >
                            Dismiss
                          </button>
                        </div>
                      )}
                      {item.status === 'pending' && item.itemType !== 'add_medication' && (
                        <button
                          onClick={() => handleCompleteItem(item.id)}
                          className="ml-4 px-3 py-1 text-sm bg-green-600 text-white rounded hover:bg-green-700 transition-colors"
                        >
                          Mark Complete
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}

      {/* Summary footer */}
      {items.length > 0 && (
        <div className="mt-4 pt-4 border-t grid grid-cols-3 gap-4 text-sm">
          <div>
            <div className="text-gray-600">Pending</div>
            <div className="text-xl font-semibold text-yellow-600">{counts.pending}</div>
          </div>
          <div>
            <div className="text-gray-600">Overdue</div>
            <div className="text-xl font-semibold text-red-600">{counts.overdue}</div>
          </div>
          <div>
            <div className="text-gray-600">Completed</div>
            <div className="text-xl font-semibold text-green-600">{counts.completed}</div>
          </div>
        </div>
      )}

      {/* Overdue alert */}
      {counts.overdue > 0 && (
        <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg">
          <div className="flex items-start gap-2">
            <span className="text-red-600 text-xl">⚠️</span>
            <div className="flex-1">
              <div className="text-sm font-medium text-red-800">Overdue Items</div>
              <div className="text-sm text-red-700 mt-1">
                {counts.overdue} item{counts.overdue !== 1 ? 's are' : ' is'} overdue and require immediate attention.
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

