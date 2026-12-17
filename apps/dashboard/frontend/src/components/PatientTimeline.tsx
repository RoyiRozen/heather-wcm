/**
 * Patient Timeline Component
 * Visual timeline showing Days 1, 3, 7, 14, 30 post-discharge touchpoints
 */

import { useEffect, useState } from 'react';

interface TimelineItem {
  day: number;
  type: string;
  date: Date;
  status: 'completed' | 'upcoming' | 'current';
  description: string;
}

interface PatientTimelineProps {
  dischargeDate: string | Date;
  lastContactDate?: string | Date;
}

export default function PatientTimeline({ dischargeDate, lastContactDate }: PatientTimelineProps) {
  const [timelineItems, setTimelineItems] = useState<TimelineItem[]>([]);

  useEffect(() => {
    calculateTimeline();
  }, [dischargeDate, lastContactDate]);

  const calculateTimeline = () => {
    const discharge = new Date(dischargeDate);
    const now = new Date();

    const items: TimelineItem[] = [
      {
        day: 0,
        type: 'discharge',
        date: discharge,
        status: 'completed',
        description: 'Hospital Discharge',
      },
      {
        day: 1,
        type: 'day-1-checkin',
        date: addDays(discharge, 1),
        status: 'upcoming',
        description: 'Initial Home Check-in',
      },
      {
        day: 3,
        type: 'day-3-checkin',
        date: addDays(discharge, 3),
        status: 'upcoming',
        description: 'Symptom Check',
      },
      {
        day: 7,
        type: 'clinic-visit',
        date: addDays(discharge, 7),
        status: 'upcoming',
        description: 'First Clinic Visit',
      },
      {
        day: 14,
        type: 'day-14-checkin',
        date: addDays(discharge, 14),
        status: 'upcoming',
        description: 'Post-Visit Follow-up',
      },
      {
        day: 30,
        type: 'day-30-checkin',
        date: addDays(discharge, 30),
        status: 'upcoming',
        description: '30-Day Stability Check',
      },
    ];

    // Calculate status for each item
    items.forEach((item, index) => {
      if (index === 0) {
        item.status = 'completed';
        return;
      }

      const daysDiff = Math.floor((now.getTime() - item.date.getTime()) / (1000 * 60 * 60 * 24));

      if (daysDiff > 1) {
        item.status = 'completed';
      } else if (daysDiff >= -1 && daysDiff <= 1) {
        item.status = 'current';
      } else {
        item.status = 'upcoming';
      }
    });

    setTimelineItems(items);
  };

  const addDays = (date: Date, days: number): Date => {
    const result = new Date(date);
    result.setDate(result.getDate() + days);
    return result;
  };

  const formatDate = (date: Date): string => {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'completed':
        return 'bg-green-500';
      case 'current':
        return 'bg-yellow-500 animate-pulse';
      case 'upcoming':
        return 'bg-gray-300';
      default:
        return 'bg-gray-300';
    }
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'completed':
        return '✓';
      case 'current':
        return '●';
      case 'upcoming':
        return '○';
      default:
        return '○';
    }
  };

  const daysSinceDischarge = Math.floor(
    (new Date().getTime() - new Date(dischargeDate).getTime()) / (1000 * 60 * 60 * 24)
  );

  return (
    <div className="card">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold">Post-Discharge Timeline</h3>
        <div className="text-sm text-gray-600">
          Day {daysSinceDischarge} post-discharge
        </div>
      </div>

      {/* Timeline visualization */}
      <div className="relative">
        {/* Vertical line */}
        <div className="absolute left-6 top-0 bottom-0 w-0.5 bg-gray-200" />

        {/* Timeline items */}
        <div className="space-y-6">
          {timelineItems.map((item, index) => (
            <div key={item.day} className="relative pl-14">
              {/* Timeline marker */}
              <div
                className={`absolute left-3 w-6 h-6 rounded-full border-4 border-white flex items-center justify-center text-white text-xs font-bold ${getStatusColor(
                  item.status
                )}`}
              >
                {getStatusIcon(item.status)}
              </div>

              {/* Content */}
              <div
                className={`p-4 rounded-lg border-2 ${
                  item.status === 'current'
                    ? 'border-yellow-400 bg-yellow-50'
                    : item.status === 'completed'
                    ? 'border-green-200 bg-green-50'
                    : 'border-gray-200 bg-gray-50'
                }`}
              >
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <h4 className="font-semibold">{item.description}</h4>
                      {item.status === 'current' && (
                        <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-200 text-yellow-800">
                          Today
                        </span>
                      )}
                    </div>

                    <div className="text-sm text-gray-600 mt-1">
                      Day {item.day} • {formatDate(item.date)}
                    </div>

                    {/* Status-specific content */}
                    {item.status === 'completed' && item.day > 0 && (
                      <div className="text-sm text-green-700 mt-2">
                        ✓ Check-in completed
                        {lastContactDate && (
                          <span className="text-gray-600 ml-2">
                            (Last contact: {new Date(lastContactDate).toLocaleDateString()})
                          </span>
                        )}
                      </div>
                    )}

                    {item.status === 'current' && (
                      <div className="text-sm text-yellow-700 mt-2 font-medium">
                        🚨 Due for check-in today
                      </div>
                    )}

                    {item.status === 'upcoming' && item.day > 0 && (
                      <div className="text-sm text-gray-500 mt-2">
                        Scheduled in {Math.ceil((item.date.getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24))} days
                      </div>
                    )}

                    {/* Milestone-specific notes */}
                    {item.day === 1 && (
                      <div className="text-xs text-gray-600 mt-2 italic">
                        Critical high-risk period for readmission
                      </div>
                    )}
                    {item.day === 7 && (
                      <div className="text-xs text-gray-600 mt-2 italic">
                        First clinic visit - medication review
                      </div>
                    )}
                    {item.day === 30 && (
                      <div className="text-xs text-gray-600 mt-2 italic">
                        30-day milestone - assess long-term stability
                      </div>
                    )}
                  </div>

                  {/* Risk indicator for early days */}
                  {item.day <= 7 && item.day > 0 && item.status !== 'completed' && (
                    <div className="ml-4">
                      <span className="px-2 py-1 rounded text-xs font-medium bg-red-100 text-red-700">
                        High Risk
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Summary footer */}
      <div className="mt-6 pt-4 border-t">
        <div className="grid grid-cols-3 gap-4 text-sm">
          <div>
            <div className="text-gray-600">Completed</div>
            <div className="text-xl font-semibold text-green-600">
              {timelineItems.filter(i => i.status === 'completed').length}
            </div>
          </div>
          <div>
            <div className="text-gray-600">Current</div>
            <div className="text-xl font-semibold text-yellow-600">
              {timelineItems.filter(i => i.status === 'current').length}
            </div>
          </div>
          <div>
            <div className="text-gray-600">Upcoming</div>
            <div className="text-xl font-semibold text-gray-600">
              {timelineItems.filter(i => i.status === 'upcoming').length}
            </div>
          </div>
        </div>
      </div>

      {/* Days 1-7 warning */}
      {daysSinceDischarge >= 0 && daysSinceDischarge <= 7 && (
        <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg">
          <div className="flex items-start gap-2">
            <span className="text-red-600 text-xl">⚠️</span>
            <div className="flex-1">
              <div className="text-sm font-medium text-red-800">High-Risk Post-Discharge Period</div>
              <div className="text-sm text-red-700 mt-1">
                Days 1-7 have the highest readmission risk. Intensified monitoring and proactive outreach recommended.
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

