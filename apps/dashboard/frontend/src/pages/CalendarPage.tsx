/**
 * Calendar Page Component
 * Displays upcoming patient visits organized by location and day of week
 * 
 * Schedule:
 * - The Bronx: Monday & Wednesday
 * - Manhattan: Monday & Wednesday  
 * - Brooklyn: Tuesday & Thursday
 * - Queens: Tuesday & Thursday
 */

import { useState, useEffect } from 'react';
import { api, type Patient } from '../api';

interface Visit {
  id: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  location: 'The Bronx' | 'Manhattan' | 'Brooklyn' | 'Queens';
  date: Date;
  dayOfWeek: string;
  time: string;
  visitType: string;
  notes?: string;
}

interface LocationSchedule {
  location: string;
  days: string[];
  dotColor: string;
  badgeColor: string;
  visits: Visit[];
}

export default function CalendarPage() {
  const [visits, setVisits] = useState<Visit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'calendar' | 'list'>('calendar');

  const locationSchedules: LocationSchedule[] = [
    {
      location: 'The Bronx',
      days: ['Monday', 'Wednesday'],
      dotColor: 'bg-pink-400',
      badgeColor: 'bg-teal-600',
      visits: [],
    },
    {
      location: 'Manhattan',
      days: ['Monday', 'Wednesday'],
      dotColor: 'bg-blue-500',
      badgeColor: 'bg-blue-500',
      visits: [],
    },
    {
      location: 'Brooklyn',
      days: ['Tuesday', 'Thursday'],
      dotColor: 'bg-[rgba(105,154,214,1)]',
      badgeColor: 'bg-[rgba(105,154,214,1)]',
      visits: [],
    },
    {
      location: 'Queens',
      days: ['Tuesday', 'Thursday'],
      dotColor: 'bg-purple-500',
      badgeColor: 'bg-purple-500',
      visits: [],
    },
  ];

  useEffect(() => {
    fetchVisits();
  }, []);

  const fetchVisits = async () => {
    try {
      setLoading(true);
      setError(null);
      const patients = await api.getPatients();
      const generatedVisits = generateVisits(patients);
      setVisits(generatedVisits);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load visits');
    } finally {
      setLoading(false);
    }
  };

  const generateVisits = (patients: Patient[]): Visit[] => {
    const visits: Visit[] = [];
    const locations: ('The Bronx' | 'Manhattan' | 'Brooklyn' | 'Queens')[] = [
      'The Bronx',
      'Manhattan',
      'Brooklyn',
      'Queens',
    ];

    const locationDays: Record<string, string[]> = {
      'The Bronx': ['Monday', 'Wednesday'],
      'Manhattan': ['Monday', 'Wednesday'],
      'Brooklyn': ['Tuesday', 'Thursday'],
      'Queens': ['Tuesday', 'Thursday'],
    };

    const visitTypes = [
      'Regular Check-up',
      'Follow-up Appointment',
      'Initial Consultation',
      'Routine Monitoring',
      'Assessment',
    ];

    // Generate visits for next 4 weeks
    const today = new Date();
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    let visitIndex = 0;
    for (let week = 0; week < 4; week++) {
      for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
        const date = new Date(today);
        date.setDate(date.getDate() + week * 7 + dayOffset);
        const dayOfWeek = dayNames[date.getDay()];

        // Find locations that have visits on this day
        const locationsForDay = Object.entries(locationDays)
          .filter(([, days]) => days.includes(dayOfWeek))
          .map(([location]) => location as 'The Bronx' | 'Manhattan' | 'Brooklyn' | 'Queens');

        // Assign patients to these locations
        locationsForDay.forEach((location) => {
          if (visitIndex < patients.length) {
            const patient = patients[visitIndex];
            const hour = Math.floor(Math.random() * 5) + 9; // 9 AM to 1 PM
            const minute = Math.floor(Math.random() * 60);

            visits.push({
              id: `visit-${visitIndex}-${week}-${dayOffset}`,
              patientId: patient.id,
              patientName: `${patient.firstName || 'Patient'} ${patient.lastName || ''}`.trim(),
              patientPhone: patient.phone,
              location,
              date: new Date(date),
              dayOfWeek,
              time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
              visitType: visitTypes[visitIndex % visitTypes.length],
              notes: `Visit at ${location} location`,
            });
            visitIndex++;
          }
        });
      }
    }

    return visits;
  };

  const getLocationSchedule = (): LocationSchedule[] => {
    return locationSchedules.map((schedule) => ({
      ...schedule,
      visits: selectedLocation
        ? visits.filter((v) => v.location === selectedLocation)
        : visits.filter((v) => v.location === schedule.location),
    }));
  };

  const groupVisitsByDayOfWeek = (locationVisits: Visit[]) => {
    const grouped: Record<string, Visit[]> = {};
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    dayNames.forEach((day) => {
      grouped[day] = locationVisits
        .filter((v) => v.dayOfWeek === day)
        .sort((a, b) => a.time.localeCompare(b.time));
    });

    return grouped;
  };

  const getUpcomingVisits = () => {
    const now = new Date();
    return visits
      .filter((v) => v.date >= now)
      .sort((a, b) => a.date.getTime() - b.date.getTime())
      .slice(0, 20);
  };

  if (loading) {
    return (
      <div className="min-h-screen">

        <div className="max-w-7xl mx-auto px-6 py-12 flex flex-col items-center justify-center">
          <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-[var(--brand-primary)] mb-4"></div>
          <p className="text-[var(--fg-muted)]">Loading upcoming visits...</p>
        </div>
      </div>
    );
  }

  const schedules = getLocationSchedule();
  const upcomingVisits = getUpcomingVisits();

  return (
    <div className="min-h-screen">
      {/* Navigation Sub-bar */}


      <div className="max-w-7xl mx-auto px-6 py-8">
        {/* Header */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-3xl font-bold text-[var(--mc-ink)] mb-1">Upcoming Visits</h1>
            <p className="text-sm text-[var(--fg-muted)]">
              Patient visits scheduled across all locations
            </p>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setViewMode('calendar')}
              className={`px-4 py-2 rounded-lg font-medium transition-colors ${viewMode === 'calendar'
                  ? 'bg-[var(--brand-primary)] text-white'
                  : 'bg-white border border-[var(--border)] text-[var(--fg)] hover:bg-gray-50'
                }`}
            >
              Calendar View
            </button>
            <button
              onClick={() => setViewMode('list')}
              className={`px-4 py-2 rounded-lg font-medium transition-colors ${viewMode === 'list'
                  ? 'bg-[var(--brand-primary)] text-white'
                  : 'bg-white border border-[var(--border)] text-[var(--fg)] hover:bg-gray-50'
                }`}
            >
              List View
            </button>
          </div>
        </div>

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg mb-6">
            ⚠️ {error}
          </div>
        )}

        {/* Location Filter */}
        <div className="card p-6 mb-6">
          <h3 className="text-sm font-semibold text-[var(--fg)] mb-3">Filter by Location</h3>
          <div className="flex gap-2 flex-wrap">
            <button
              onClick={() => setSelectedLocation(null)}
              className={`px-4 py-2 rounded-lg font-medium transition-colors ${selectedLocation === null
                  ? 'bg-[var(--brand-primary)] text-white'
                  : 'bg-white border border-[var(--border)] text-[var(--fg)] hover:bg-gray-50'
                }`}
            >
              All Locations
            </button>
            {locationSchedules.map((schedule) => (
              <button
                key={schedule.location}
                onClick={() => setSelectedLocation(schedule.location)}
                className={`px-4 py-2 rounded-lg font-medium transition-colors flex items-center gap-2 ${selectedLocation === schedule.location
                    ? 'bg-[var(--brand-primary)] text-white'
                    : 'bg-white border border-[var(--border)] text-[var(--fg)] hover:bg-gray-50'
                  }`}
              >
                <div
                  className={`w-3 h-3 rounded-full ${schedule.dotColor} border-0`}
                  style={{ borderColor: 'transparent', borderStyle: 'none', borderImage: 'none' }}
                ></div>
                {schedule.location}
              </button>
            ))}
          </div>
        </div>

        {/* Calendar/List View */}
        {viewMode === 'calendar' ? (
          // Calendar Grid View
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
            {schedules.map((schedule) => (
              <div key={schedule.location} className="card p-6">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-4 h-4 rounded-full bg-teal-600"></div>
                  <h2 className="text-lg font-semibold text-[var(--fg)]">{schedule.location}</h2>
                  <span className="text-sm text-[var(--fg-muted)] ml-auto">
                    {schedule.days.join(', ')}
                  </span>
                </div>

                {schedule.visits.length > 0 ? (
                  <div className="space-y-4">
                    {Object.entries(groupVisitsByDayOfWeek(schedule.visits)).map(
                      ([day, dayVisits]) =>
                        dayVisits.length > 0 && (
                          <div key={day} className="border-t border-[var(--border)] pt-4">
                            <h3 className="font-semibold text-sm text-[var(--fg)] mb-3">
                              📅 {day}
                            </h3>
                            <div className="space-y-2">
                              {dayVisits.map((visit) => (
                                <div
                                  key={visit.id}
                                  className="bg-[var(--bg-elevated)] p-3 rounded-lg hover:shadow-md transition-shadow cursor-pointer"
                                  onClick={() => window.location.href = `/patient/${visit.patientId}`}
                                >
                                  <div className="flex items-start justify-between">
                                    <div className="flex-1">
                                      <div className="font-semibold text-sm text-[var(--fg)]">
                                        {visit.patientName}
                                      </div>
                                      <div className="text-xs text-[var(--fg-muted)] mt-1">
                                        {visit.time} • {visit.visitType}
                                      </div>
                                      <div className="text-xs text-[var(--fg-muted)] mt-1">
                                        📞 {visit.patientPhone}
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )
                    )}
                  </div>
                ) : (
                  <div className="py-8 text-center text-[var(--fg-muted)]">
                    No upcoming visits scheduled for {schedule.location}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          // List View
          <div className="card overflow-hidden">
            {upcomingVisits.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="min-w-full">
                  <thead className="bg-[var(--bg-elevated)]">
                    <tr>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase tracking-wider">
                        Date & Time
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase tracking-wider">
                        Patient Name
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase tracking-wider">
                        Phone
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase tracking-wider">
                        Location
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase tracking-wider">
                        Visit Type
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-[var(--fg)] uppercase tracking-wider">
                        Action
                      </th>
                    </tr>
                  </thead>
                  <tbody className="bg-white divide-y divide-[var(--border)]">
                    {upcomingVisits.map((visit) => {
                      const locationSchedule = locationSchedules.find(
                        (s) => s.location === visit.location
                      );
                      return (
                        <tr key={visit.id} className="hover:bg-gray-50 transition-colors">
                          <td className="px-6 py-4 whitespace-nowrap text-sm text-[var(--fg)]">
                            {visit.date.toLocaleDateString()} {visit.time}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-[var(--fg)]">
                            {visit.patientName}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-sm text-[var(--fg-muted)]">
                            {visit.patientPhone}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap">
                            <div className="flex items-center gap-2">
                              {locationSchedule && (
                                <div
                                  className={`w-3 h-3 rounded-full ${locationSchedule.dotColor} border-0`}
                                  style={{ borderColor: 'transparent', borderStyle: 'none', borderImage: 'none' }}
                                ></div>
                              )}
                              <span className="text-sm text-[var(--fg)]">{visit.location}</span>
                            </div>
                          </td>
                          <td className="px-6 py-4 text-sm text-[var(--fg)]">
                            {visit.visitType}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap">
                            <button
                              onClick={() => window.location.href = `/patient/${visit.patientId}`}
                              className="text-[var(--brand-primary)] hover:text-[var(--brand-primary)] hover:underline text-sm font-medium"
                            >
                              View Patient
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="py-12 text-center text-[var(--fg-muted)]">
                No upcoming visits scheduled
              </div>
            )}
          </div>
        )}

        {/* Summary Stats */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-8">
          {locationSchedules.map((schedule) => {
            const locationVisits = selectedLocation
              ? visits.filter(
                (v) => v.location === selectedLocation && v.location === schedule.location
              )
              : visits.filter((v) => v.location === schedule.location);
            return (
              <div key={schedule.location} className="card p-4">
                <div className="flex items-center gap-2 mb-2">
                  <div
                    className={`w-3 h-3 rounded-full ${schedule.dotColor} border-0`}
                    style={{ borderColor: 'transparent', borderStyle: 'none', borderImage: 'none' }}
                  ></div>
                  <div className="text-sm font-medium text-[var(--fg)]">
                    {schedule.location}
                  </div>
                </div>
                <div className="text-2xl font-bold text-[var(--fg)]">
                  {locationVisits.length}
                </div>
                <div className="text-xs text-[var(--fg-muted)] mt-1">
                  Visits scheduled
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}


