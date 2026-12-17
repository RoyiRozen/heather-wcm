/**
 * Weight Trend Chart Component
 * Displays patient weight trend over time with baseline and alert indicators
 */

import { useEffect, useState } from 'react';
import { fetchWeightLogs } from '../api';

interface WeightLog {
  id: string;
  weightLbs: string | number;
  loggedAt: string;
  changeFromBaseline: string | number | null;
  changeFromPrevious: string | number | null;
  alertTriggered: boolean;
  source: string;
}

interface WeightTrendChartProps {
  patientId: string;
  baselineWeight?: number;
  days?: number;
}

export default function WeightTrendChart({ 
  patientId, 
  baselineWeight,
  days = 7 
}: WeightTrendChartProps) {
  const [logs, setLogs] = useState<WeightLog[]>([]);
  const [trend, setTrend] = useState<'increasing' | 'stable' | 'decreasing'>('stable');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadWeightLogs();
  }, [patientId, days]);

  const loadWeightLogs = async () => {
    try {
      setLoading(true);
      const data = await fetchWeightLogs(patientId, days);
      setLogs((data.logs as WeightLog[]) || []);
      setTrend(data.trend || 'stable');
      setError(null);
    } catch (err) {
      console.error('Error loading weight logs:', err);
      setError('Failed to load weight data');
    } finally {
      setLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Weight Trend ({days} days)</h3>
        <div className="flex items-center justify-center py-8">
          <div className="text-gray-500">Loading weight data...</div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Weight Trend ({days} days)</h3>
        <div className="text-red-600">{error}</div>
      </div>
    );
  }

  if (logs.length === 0) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Weight Trend ({days} days)</h3>
        <div className="text-gray-500 text-center py-8">
          No weight logs recorded yet
        </div>
      </div>
    );
  }

  // Reverse logs to show oldest first
  const sortedLogs = [...logs].reverse();

  // Calculate chart dimensions
  const weights = sortedLogs.map(l => parseFloat(l.weightLbs as string));
  const minWeight = Math.min(...weights, baselineWeight || Infinity) - 2;
  const maxWeight = Math.max(...weights, baselineWeight || -Infinity) + 2;
  const weightRange = maxWeight - minWeight;

  // Chart dimensions
  const chartWidth = 600;
  const chartHeight = 200;
  const padding = { top: 20, right: 20, bottom: 40, left: 50 };

  // Calculate points for line chart
  const points = sortedLogs.map((log, index) => {
    const x = padding.left + (index / Math.max(sortedLogs.length - 1, 1)) * (chartWidth - padding.left - padding.right);
    const weight = parseFloat(log.weightLbs as string);
    const y = chartHeight - padding.bottom - ((weight - minWeight) / weightRange) * (chartHeight - padding.top - padding.bottom);
    return { x, y, log };
  });

  // Baseline line Y position
  const baselineY = baselineWeight
    ? chartHeight - padding.bottom - ((baselineWeight - minWeight) / weightRange) * (chartHeight - padding.top - padding.bottom)
    : null;

  // Trend indicator
  const trendColors = {
    increasing: 'text-red-600',
    stable: 'text-green-600',
    decreasing: 'text-blue-600',
  };

  const trendIcons = {
    increasing: '↗',
    stable: '→',
    decreasing: '↘',
  };

  return (
    <div className="card">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold">Weight Trend ({days} days)</h3>
        <div className={`flex items-center gap-2 text-sm font-medium ${trendColors[trend]}`}>
          <span className="text-2xl">{trendIcons[trend]}</span>
          <span className="capitalize">{trend}</span>
        </div>
      </div>

      {/* Simple SVG Line Chart */}
      <div className="mb-4 overflow-x-auto">
        <svg width={chartWidth} height={chartHeight} className="bg-gray-50 rounded">
          {/* Grid lines */}
          <g stroke="#e5e7eb" strokeWidth="1">
            {[0, 0.25, 0.5, 0.75, 1].map((fraction) => {
              const y = padding.top + fraction * (chartHeight - padding.top - padding.bottom);
              return (
                <line key={fraction} x1={padding.left} y1={y} x2={chartWidth - padding.right} y2={y} />
              );
            })}
          </g>

          {/* Baseline line */}
          {baselineY && (
            <>
              <line
                x1={padding.left}
                y1={baselineY}
                x2={chartWidth - padding.right}
                y2={baselineY}
                stroke="#9ca3af"
                strokeWidth="2"
                strokeDasharray="5,5"
              />
              <text x={padding.left - 5} y={baselineY - 5} fontSize="10" fill="#9ca3af" textAnchor="end">
                Baseline
              </text>
            </>
          )}

          {/* Weight line */}
          <polyline
            points={points.map(p => `${p.x},${p.y}`).join(' ')}
            fill="none"
            stroke="#3b82f6"
            strokeWidth="2"
          />

          {/* Data points */}
          {points.map((point, index) => (
            <g key={index}>
              <circle
                cx={point.x}
                cy={point.y}
                r={point.log.alertTriggered ? 6 : 4}
                fill={point.log.alertTriggered ? '#dc2626' : '#3b82f6'}
                stroke="white"
                strokeWidth="2"
              />
              {point.log.alertTriggered && (
                <text x={point.x} y={point.y - 15} fontSize="20" textAnchor="middle">
                  ⚠️
                </text>
              )}
            </g>
          ))}

          {/* X-axis labels (dates) */}
          {points.map((point, index) => {
            // Show every other label to avoid crowding
            if (index % Math.ceil(points.length / 5) !== 0) return null;
            const date = new Date(point.log.loggedAt);
            const label = `${date.getMonth() + 1}/${date.getDate()}`;
            return (
              <text
                key={`label-${index}`}
                x={point.x}
                y={chartHeight - 10}
                fontSize="12"
                fill="#6b7280"
                textAnchor="middle"
              >
                {label}
              </text>
            );
          })}

          {/* Y-axis labels (weights) */}
          {[0, 0.5, 1].map((fraction) => {
            const weight = minWeight + fraction * weightRange;
            const y = chartHeight - padding.bottom - fraction * (chartHeight - padding.top - padding.bottom);
            return (
              <text
                key={`weight-${fraction}`}
                x={padding.left - 10}
                y={y + 4}
                fontSize="12"
                fill="#6b7280"
                textAnchor="end"
              >
                {weight.toFixed(1)}
              </text>
            );
          })}
        </svg>
      </div>

      {/* Weight log table */}
      <div className="max-h-60 overflow-y-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-100 sticky top-0">
            <tr>
              <th className="px-4 py-2 text-left">Date</th>
              <th className="px-4 py-2 text-left">Weight (lbs)</th>
              <th className="px-4 py-2 text-left">Change</th>
              <th className="px-4 py-2 text-left">Source</th>
              <th className="px-4 py-2 text-left">Alert</th>
            </tr>
          </thead>
          <tbody>
            {logs.map((log) => {
              const date = new Date(log.loggedAt);
              const change = log.changeFromPrevious 
                ? parseFloat(log.changeFromPrevious as string)
                : null;
              
              return (
                <tr key={log.id} className="border-b hover:bg-gray-50">
                  <td className="px-4 py-2">
                    {date.toLocaleDateString()} {date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </td>
                  <td className="px-4 py-2 font-medium">
                    {parseFloat(log.weightLbs as string).toFixed(1)} lbs
                  </td>
                  <td className="px-4 py-2">
                    {change !== null ? (
                      <span className={change >= 0 ? 'text-red-600' : 'text-green-600'}>
                        {change >= 0 ? '+' : ''}{change.toFixed(1)} lbs
                      </span>
                    ) : (
                      <span className="text-gray-400">n/a</span>
                    )}
                  </td>
                  <td className="px-4 py-2 capitalize">
                    {log.source}
                  </td>
                  <td className="px-4 py-2">
                    {log.alertTriggered && (
                      <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-red-100 text-red-800">
                        ⚠️ Alert
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Summary stats */}
      <div className="mt-4 pt-4 border-t grid grid-cols-3 gap-4 text-sm">
        <div>
          <div className="text-gray-600">Latest</div>
          <div className="text-lg font-semibold">
            {parseFloat(logs[0].weightLbs as string).toFixed(1)} lbs
          </div>
        </div>
        {baselineWeight && (
          <div>
            <div className="text-gray-600">Baseline</div>
            <div className="text-lg font-semibold">
              {baselineWeight.toFixed(1)} lbs
            </div>
          </div>
        )}
        {logs[0].changeFromBaseline && (
          <div>
            <div className="text-gray-600">Total Change</div>
            <div className={`text-lg font-semibold ${
              parseFloat(logs[0].changeFromBaseline as string) >= 0 ? 'text-red-600' : 'text-green-600'
            }`}>
              {parseFloat(logs[0].changeFromBaseline as string) >= 0 ? '+' : ''}
              {parseFloat(logs[0].changeFromBaseline as string).toFixed(1)} lbs
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

