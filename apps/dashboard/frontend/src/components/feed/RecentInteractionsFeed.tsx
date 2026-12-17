import React, { useState, useMemo } from 'react';
import type { PatientUpdate } from '../../pages/FeedPage';
import { MessageSquare, Calendar, User, ChevronRight } from 'lucide-react';
import { api } from '../../api';

interface RecentInteractionsFeedProps {
    updates: PatientUpdate[];
    onSelectTranscript: (transcriptId: string, patientName: string) => void;
}

export function RecentInteractionsFeed({ updates, onSelectTranscript }: RecentInteractionsFeedProps) {
    const interactions = useMemo(() => {
        return updates
            .filter(u => u.transcriptId)
            .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    }, [updates]);

    if (interactions.length === 0) {
        return (
            <div className="py-20 text-center bg-white rounded-2xl border border-dashed border-slate-200">
                <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-slate-50 mb-4">
                    <MessageSquare className="w-6 h-6 text-slate-400" />
                </div>
                <p className="text-slate-500 font-medium">No recent conversation transcripts found.</p>
                <p className="text-slate-400 text-sm mt-1">AI agent interactions will appear here once they occur.</p>
            </div>
        );
    }

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {interactions.map((interaction) => (
                <TranscriptCard
                    key={interaction.id}
                    interaction={interaction}
                    onClick={() => onSelectTranscript(interaction.transcriptId!, interaction.patientName)}
                />
            ))}
        </div>
    );
}

function TranscriptCard({ interaction, onClick }: { interaction: PatientUpdate; onClick: () => void }) {
    return (
        <div
            onClick={onClick}
            className="group bg-white rounded-2xl border border-slate-200 p-5 hover:shadow-xl hover:border-blue-200 transition-all cursor-pointer flex flex-col h-full"
        >
            <div className="flex items-start justify-between mb-4">
                <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center text-white font-bold text-sm shadow-sm">
                        {interaction.patientInitials}
                    </div>
                    <div>
                        <h3 className="font-bold text-slate-800 group-hover:text-blue-600 transition-colors leading-tight">
                            {interaction.patientName}
                        </h3>
                        <div className="flex items-center gap-1.5 mt-0.5">
                            <span className={`w-1.5 h-1.5 rounded-full ${interaction.priority === 'urgent' ? 'bg-red-500' : 'bg-emerald-500'}`}></span>
                            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider uppercase">
                                {interaction.encounterType.replace(/-/g, ' ')}
                            </span>
                        </div>
                    </div>
                </div>
                <div className="text-right">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-tighter">
                        {interaction.timestamp.toLocaleDateString([], { month: 'short', day: 'numeric' })}
                    </div>
                    <div className="text-[10px] text-slate-400">
                        {interaction.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </div>
                </div>
            </div>

            <div className="flex-1 bg-slate-50/50 rounded-xl p-3 mb-4 group-hover:bg-blue-50/30 transition-colors border border-transparent group-hover:border-blue-100">
                <p className="text-sm text-slate-600 line-clamp-3 leading-relaxed">
                    {interaction.summary}
                </p>
            </div>

            <div className="flex items-center justify-between pt-2 mt-auto border-t border-slate-50">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-600">
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>View Transcript</span>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-300 group-hover:text-blue-400 group-hover:translate-x-0.5 transition-all" />
            </div>
        </div>
    );
}
