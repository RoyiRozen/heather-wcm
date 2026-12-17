import React, { useEffect, useState } from 'react';
import { api, type MotivationProfile as MotivationProfileType } from '../api';

interface MotivationProfileProps {
    patientId: string;
}

export const MotivationProfile: React.FC<MotivationProfileProps> = ({ patientId }) => {
    const [profile, setProfile] = useState<MotivationProfileType | null>(null);
    const [loading, setLoading] = useState(true);
    const [startingSession, setStartingSession] = useState(false);

    useEffect(() => {
        loadProfile();
    }, [patientId]);

    const loadProfile = async () => {
        try {
            const data = await api.getMotivationProfile(patientId);
            setProfile(data);
        } catch (error) {
            console.error('Failed to load motivation profile', error);
        } finally {
            setLoading(false);
        }
    };

    const handleStartSession = async () => {
        setStartingSession(true);
        try {
            await api.startMotivationSession(patientId);
            // Reload profile to update status
            await loadProfile();
        } catch (error) {
            console.error('Failed to start session', error);
            alert('Failed to start motivation session');
        } finally {
            setStartingSession(false);
        }
    };

    if (loading) {
        return <div className="animate-pulse h-48 bg-gray-100 rounded-lg"></div>;
    }

    if (!profile) {
        return null;
    }

    const hasData = profile.values.length > 0 || profile.healthGoals.length > 0;

    return (
        <div className="bg-white rounded-lg shadow p-6 mb-6">
            <div className="flex justify-between items-center mb-4">
                <h2 className="text-xl font-semibold text-gray-800">Motivation & Why</h2>
                {profile.status !== 'completed' && (
                    <div className="flex items-center gap-2">
                        {profile.status === 'in_progress' && (
                            <div className="flex items-center gap-1 px-2 py-1 bg-green-100 text-green-700 rounded text-xs font-medium" title="Agent will dynamically switch between Clinical and Motivation modes based on patient responsiveness during voice calls.">
                                <span className="w-2 h-2 bg-green-500 rounded-full animate-pulse"></span>
                                Voice Enabled
                            </div>
                        )}
                        <button
                            onClick={handleStartSession}
                            disabled={startingSession || profile.status === 'in_progress'}
                            className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${profile.status === 'in_progress'
                                ? 'bg-yellow-100 text-yellow-800 cursor-default'
                                : 'bg-indigo-600 text-white hover:bg-indigo-700'
                                }`}
                        >
                            {startingSession ? 'Starting...' : profile.status === 'in_progress' ? 'Intake In Progress' : 'Start Intake'}
                        </button>
                    </div>
                )}
            </div>

            {!hasData && profile.status !== 'completed' ? (
                <div className="text-gray-500 text-center py-8 bg-gray-50 rounded-lg border border-dashed border-gray-300">
                    <p>No motivation profile available yet.</p>
                    <p className="text-sm mt-2">Start an intake session to gather patient's values and goals.</p>
                </div>
            ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div>
                        <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider mb-3">Core Values</h3>
                        <div className="flex flex-wrap gap-2 mb-6">
                            {profile.values.length > 0 ? (
                                profile.values.map((value, idx) => (
                                    <span key={idx} className="px-3 py-1 bg-indigo-100 text-indigo-800 rounded-full text-sm font-medium">
                                        {value}
                                    </span>
                                ))
                            ) : (
                                <span className="text-gray-400 italic">None identified</span>
                            )}
                        </div>

                        <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider mb-3">Health Goals</h3>
                        <ul className="space-y-2 mb-6">
                            {profile.healthGoals.length > 0 ? (
                                profile.healthGoals.map((goal, idx) => (
                                    <li key={idx} className="flex items-start">
                                        <span className="flex-shrink-0 h-5 w-5 text-green-500 mr-2">✓</span>
                                        <span className="text-gray-700">{goal}</span>
                                    </li>
                                ))
                            ) : (
                                <li className="text-gray-400 italic">None identified</li>
                            )}
                        </ul>
                    </div>

                    <div>
                        <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider mb-3">Barriers (COM-B)</h3>
                        <div className="space-y-3 mb-6">
                            {Object.entries(profile.barriers).length > 0 ? (
                                Object.entries(profile.barriers).map(([category, items]) => (
                                    <div key={category}>
                                        <span className="text-xs font-semibold text-gray-500 uppercase">{category}</span>
                                        <ul className="list-disc list-inside text-sm text-gray-700 pl-2">
                                            {items.map((item, idx) => (
                                                <li key={idx}>{item}</li>
                                            ))}
                                        </ul>
                                    </div>
                                ))
                            ) : (
                                <p className="text-gray-400 italic">None identified</p>
                            )}
                        </div>

                        <div className="grid grid-cols-2 gap-4">
                            <div className="bg-gray-50 p-3 rounded-lg text-center">
                                <div className="text-2xl font-bold text-indigo-600">
                                    {profile.importanceScore !== undefined ? profile.importanceScore : '-'}
                                    <span className="text-sm text-gray-400 font-normal">/10</span>
                                </div>
                                <div className="text-xs text-gray-500 uppercase mt-1">Importance</div>
                            </div>
                            <div className="bg-gray-50 p-3 rounded-lg text-center">
                                <div className="text-2xl font-bold text-indigo-600">
                                    {profile.confidenceScore !== undefined ? profile.confidenceScore : '-'}
                                    <span className="text-sm text-gray-400 font-normal">/10</span>
                                </div>
                                <div className="text-xs text-gray-500 uppercase mt-1">Confidence</div>
                            </div>
                        </div>

                        {profile.preferredSupportStyle && (
                            <div className="mt-4">
                                <h3 className="text-sm font-medium text-gray-500 uppercase tracking-wider mb-1">Support Style</h3>
                                <p className="text-gray-700 text-sm">{profile.preferredSupportStyle}</p>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};
