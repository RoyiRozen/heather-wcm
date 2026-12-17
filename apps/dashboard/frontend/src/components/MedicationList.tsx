/**
 * Medication List Component
 * Displays patient medications with adherence rates and status
 */

import { useEffect, useState } from 'react';
import { fetchMedications } from '../api';

interface Medication {
  id: string;
  medicationName: string;
  dosage?: string;
  frequency?: string;
  prescribedDate?: string;
  isActive: boolean;
  lastTakenAt?: string;
  missedDosesCount?: number;
  adherenceRate?: string | number;
}

interface MedicationListProps {
  patientId: string;
  showInactive?: boolean;
}

export default function MedicationList({ patientId, showInactive = false }: MedicationListProps) {
  const [medications, setMedications] = useState<Medication[]>([]);
  const [overallAdherence, setOverallAdherence] = useState<number>(100);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadMedications();
  }, [patientId, showInactive]);

  const loadMedications = async () => {
    try {
      setLoading(true);
      const data = await fetchMedications(patientId, !showInactive);
      const nextMedications = data.medications || [];
      setMedications(nextMedications);

      const adherenceFromApi = typeof data.adherenceRate === 'number' && !isNaN(data.adherenceRate)
        ? data.adherenceRate
        : null;

      if (adherenceFromApi !== null) {
        setOverallAdherence(adherenceFromApi);
      } else {
        const adherences = nextMedications
          .filter(m => m.adherenceRate !== undefined)
          .map(m => typeof m.adherenceRate === 'string' ? parseFloat(m.adherenceRate) : m.adherenceRate)
          .filter((rate): rate is number => typeof rate === 'number' && !isNaN(rate));
        const avgAdherence = adherences.length > 0
          ? adherences.reduce((sum, rate) => (sum ?? 0) + (rate ?? 0), 0) / adherences.length
          : 100;
        setOverallAdherence(avgAdherence);
      }

      setError(null);
    } catch (err) {
      console.error('Error loading medications:', err);
      setError('Failed to load medications');
    } finally {
      setLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Medications</h3>
        <div className="flex items-center justify-center py-8">
          <div className="text-gray-500">Loading medications...</div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Medications</h3>
        <div className="text-red-600">{error}</div>
      </div>
    );
  }

  if (medications.length === 0) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Medications</h3>
        <div className="text-gray-500 text-center py-8">
          No medications recorded
        </div>
      </div>
    );
  }

  const getAdherenceColor = (rate: number) => {
    if (rate >= 90) return 'text-green-600';
    if (rate >= 70) return 'text-yellow-600';
    return 'text-red-600';
  };

  const getAdherenceBadgeClass = (rate: number) => {
    if (rate >= 90) return 'bg-green-100 text-green-800';
    if (rate >= 70) return 'bg-yellow-100 text-yellow-800';
    return 'bg-red-100 text-red-800';
  };

  return (
    <div className="card">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold">Medications</h3>
        <div className="text-sm">
          <span className="text-gray-600">Overall Adherence: </span>
          <span className={`font-semibold ${getAdherenceColor(overallAdherence)}`}>
            {overallAdherence.toFixed(1)}%
          </span>
        </div>
      </div>

      <div className="space-y-3">
        {medications.map((med) => {
          const adherence = med.adherenceRate 
            ? parseFloat(med.adherenceRate as string)
            : 100;
          
          const lastTaken = med.lastTakenAt 
            ? new Date(med.lastTakenAt)
            : null;

          return (
            <div 
              key={med.id} 
              className="border rounded-lg p-4 hover:bg-gray-50 transition-colors"
            >
              <div className="flex items-start justify-between">
                <div className="flex-1">
                  <div className="flex items-center gap-2">
                    <h4 className="font-semibold text-base">{med.medicationName}</h4>
                    {!med.isActive && (
                      <span className="px-2 py-0.5 rounded text-xs bg-gray-200 text-gray-600">
                        Inactive
                      </span>
                    )}
                  </div>
                  
                  {(med.dosage || med.frequency) && (
                    <div className="text-sm text-gray-600 mt-1">
                      {med.dosage && <span>{med.dosage}</span>}
                      {med.dosage && med.frequency && <span className="mx-2">•</span>}
                      {med.frequency && <span>{med.frequency}</span>}
                    </div>
                  )}

                  <div className="flex items-center gap-4 mt-2 text-sm">
                    {lastTaken && (
                      <div className="text-gray-600">
                        <span className="font-medium">Last taken:</span>{' '}
                        {lastTaken.toLocaleDateString()} at{' '}
                        {lastTaken.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </div>
                    )}

                    {med.missedDosesCount && med.missedDosesCount > 0 && (
                      <div className="text-red-600">
                        <span className="font-medium">Missed doses:</span> {med.missedDosesCount}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex flex-col items-end gap-2 ml-4">
                  <span className={`inline-flex items-center px-3 py-1 rounded-full text-sm font-medium ${getAdherenceBadgeClass(adherence)}`}>
                    {adherence.toFixed(0)}% adherence
                  </span>

                  {med.missedDosesCount && med.missedDosesCount >= 2 && (
                    <span className="text-xs text-red-600 font-medium">
                      ⚠️ Adherence concern
                    </span>
                  )}
                </div>
              </div>

              {/* Adherence bar */}
              <div className="mt-3 w-full bg-gray-200 rounded-full h-2">
                <div
                  className={`h-2 rounded-full transition-all ${
                    adherence >= 90 ? 'bg-green-500' :
                    adherence >= 70 ? 'bg-yellow-500' : 'bg-red-500'
                  }`}
                  style={{ width: `${adherence}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Summary footer */}
      <div className="mt-4 pt-4 border-t">
        <div className="grid grid-cols-3 gap-4 text-sm">
          <div>
            <div className="text-gray-600">Total Medications</div>
            <div className="text-xl font-semibold">{medications.length}</div>
          </div>
          <div>
            <div className="text-gray-600">Active</div>
            <div className="text-xl font-semibold">
              {medications.filter(m => m.isActive).length}
            </div>
          </div>
          <div>
            <div className="text-gray-600">With Missed Doses</div>
            <div className="text-xl font-semibold text-red-600">
              {medications.filter(m => (m.missedDosesCount || 0) > 0).length}
            </div>
          </div>
        </div>
      </div>

      {/* Critical medications alert */}
      {medications.some(m => (m.missedDosesCount || 0) >= 2) && (
        <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg">
          <div className="flex items-start gap-2">
            <span className="text-red-600 text-xl">⚠️</span>
            <div className="flex-1">
              <div className="text-sm font-medium text-red-800">Medication Adherence Alert</div>
              <div className="text-sm text-red-700 mt-1">
                One or more medications have multiple missed doses. Consider adherence counseling.
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
