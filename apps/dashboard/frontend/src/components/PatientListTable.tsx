/**
 * PatientListTable Component
 * Interactive table for managing patients with inline editing
 * and action buttons for calls and messages
 */

import React, { useState } from 'react';
import type { Patient } from '../api';
import { updatePatientProfile, updatePatientPhone } from '../api';

interface PatientListTableProps {
  patients: Patient[];
  onPatientClick: (patient: Patient) => void;
  onInitiateCall: (patient: Patient) => void;
  onSendMessage: (patient: Patient) => void;
  onPatientUpdate: () => void;
}

export default function PatientListTable({
  patients,
  onPatientClick,
  onInitiateCall,
  onSendMessage,
  onPatientUpdate,
}: PatientListTableProps) {
  const [editingPatient, setEditingPatient] = useState<string | null>(null);
  const [editingPhone, setEditingPhone] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ firstName: '', lastName: '' });
  const [phoneForm, setPhoneForm] = useState({ phone: '', changedBy: '', reason: '' });
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleEditName = (patient: Patient) => {
    setEditingPatient(patient.id);
    setEditForm({
      firstName: patient.firstName || '',
      lastName: patient.lastName || '',
    });
    setError(null);
  };

  const handleEditPhone = (patient: Patient) => {
    setEditingPhone(patient.id);
    setPhoneForm({
      phone: patient.phone,
      changedBy: '',
      reason: '',
    });
    setError(null);
  };

  const handleSaveName = async (patientId: string) => {
    try {
      setLoading(patientId);
      setError(null);
      await updatePatientProfile(patientId, editForm.firstName, editForm.lastName);
      setEditingPatient(null);
      onPatientUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update name');
    } finally {
      setLoading(null);
    }
  };

  const handleSavePhone = async (patientId: string) => {
    try {
      if (!phoneForm.changedBy) {
        setError('Please enter your name');
        return;
      }
      setLoading(patientId);
      setError(null);
      await updatePatientPhone(
        patientId,
        phoneForm.phone,
        phoneForm.changedBy,
        phoneForm.reason || undefined
      );
      setEditingPhone(null);
      onPatientUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update phone');
    } finally {
      setLoading(null);
    }
  };

  const handleCancel = () => {
    setEditingPatient(null);
    setEditingPhone(null);
    setError(null);
  };

  const sortedPatients = [...patients].sort((a, b) => {
    const aName = `${a.lastName || ''} ${a.firstName || ''}`.trim();
    const bName = `${b.lastName || ''} ${b.firstName || ''}`.trim();
    return aName.localeCompare(bName);
  });

  const getInitials = (p: Patient) => {
    if (p.firstName && p.lastName) {
      return `${p.firstName[0]}${p.lastName[0]}`.toUpperCase();
    }
    if (p.firstName) return p.firstName.slice(0, 2).toUpperCase();
    return '??';
  };

  const getAvatarColor = (id: string) => {
    const colors = [
      'bg-pink-100 text-pink-600',
      'bg-purple-100 text-purple-600',
      'bg-indigo-100 text-indigo-600',
      'bg-blue-100 text-blue-600',
      'bg-teal-100 text-teal-600',
      'bg-orange-100 text-orange-600'
    ];
    const index = id.charCodeAt(0) % colors.length;
    return colors[index];
  };

  return (
    <div className="bg-white shadow-lg rounded-2xl overflow-hidden border border-gray-100">
      {error && (
        <div className="bg-red-50 border-l-4 border-red-400 p-4 m-4 rounded-r">
          <p className="text-sm text-red-700 font-medium">{error}</p>
        </div>
      )}
      
      <div className="overflow-x-auto custom-scrollbar">
        <table className="min-w-full divide-y divide-gray-100">
          <thead>
            <tr className="bg-gray-50/50">
              <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider w-1/4">
                Name
              </th>
              <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">
                Phone
              </th>
              <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider hidden md:table-cell">
                Language
              </th>
              <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider hidden lg:table-cell">
                Last Contact
              </th>
              <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">
                Status
              </th>
              <th className="px-6 py-4 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider min-w-[200px]">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-50">
            {sortedPatients.map((patient) => {
              const isEditingName = editingPatient === patient.id;
              const isEditingPhoneNum = editingPhone === patient.id;
              const isLoading = loading === patient.id;

              return (
                <tr key={patient.id} className="hover:bg-gray-50/80 transition-colors group">
                  {/* Name Column with Avatar */}
                  <td className="px-6 py-4 whitespace-nowrap">
                    <div className="flex items-center">
                      <div className={`flex-shrink-0 h-10 w-10 rounded-full flex items-center justify-center text-sm font-bold ${getAvatarColor(patient.id)}`}>
                        {getInitials(patient)}
                      </div>
                      <div className="ml-4">
                        {isEditingName ? (
                          <div className="space-y-2 min-w-[200px]">
                            <div className="flex gap-2">
                              <input
                                type="text"
                                placeholder="First"
                                value={editForm.firstName}
                                onChange={(e) => setEditForm({ ...editForm, firstName: e.target.value })}
                                className="block w-full px-2 py-1 text-sm border border-gray-200 rounded focus:ring-pink-500 focus:border-pink-500"
                                disabled={isLoading}
                              />
                              <input
                                type="text"
                                placeholder="Last"
                                value={editForm.lastName}
                                onChange={(e) => setEditForm({ ...editForm, lastName: e.target.value })}
                                className="block w-full px-2 py-1 text-sm border border-gray-200 rounded focus:ring-pink-500 focus:border-pink-500"
                                disabled={isLoading}
                              />
                            </div>
                            <div className="flex gap-2">
                              <button
                                onClick={() => handleSaveName(patient.id)}
                                disabled={isLoading}
                                className="text-xs bg-pink-500 text-white px-2 py-1 rounded hover:bg-pink-600"
                              >
                                Save
                              </button>
                              <button
                                onClick={handleCancel}
                                disabled={isLoading}
                                className="text-xs bg-gray-200 text-gray-700 px-2 py-1 rounded hover:bg-gray-300"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2">
                            <div 
                              onClick={() => onPatientClick(patient)}
                              className="text-sm font-medium text-gray-900 hover:text-pink-600 cursor-pointer transition-colors"
                            >
                              {patient.firstName && patient.lastName
                                ? `${patient.firstName} ${patient.lastName}`
                                : patient.firstName || patient.lastName || patient.phone || ''}
                            </div>
                            <button
                              onClick={() => handleEditName(patient)}
                              className="opacity-0 group-hover:opacity-100 transition-opacity text-gray-400 hover:text-pink-500"
                            >
                              <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                              </svg>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </td>

                  {/* Phone Column */}
                  <td className="px-6 py-4 whitespace-nowrap">
                    {isEditingPhoneNum ? (
                      <div className="space-y-2 min-w-[180px]">
                        <input
                          type="tel"
                          value={phoneForm.phone}
                          onChange={(e) => setPhoneForm({ ...phoneForm, phone: e.target.value })}
                          className="block w-full px-2 py-1 text-sm border border-gray-200 rounded focus:ring-pink-500 focus:border-pink-500"
                        />
                         <input
                          type="text"
                          placeholder="Your Name"
                          value={phoneForm.changedBy}
                          onChange={(e) => setPhoneForm({ ...phoneForm, changedBy: e.target.value })}
                          className="block w-full px-2 py-1 text-sm border border-gray-200 rounded focus:ring-pink-500 focus:border-pink-500"
                        />
                        <div className="flex gap-2">
                          <button
                            onClick={() => handleSavePhone(patient.id)}
                            disabled={isLoading}
                            className="text-xs bg-pink-500 text-white px-2 py-1 rounded hover:bg-pink-600"
                          >
                            Save
                          </button>
                          <button
                            onClick={handleCancel}
                            disabled={isLoading}
                            className="text-xs bg-gray-200 text-gray-700 px-2 py-1 rounded hover:bg-gray-300"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 text-sm text-gray-500">
                        <span>{patient.phone}</span>
                        <button
                          onClick={() => handleEditPhone(patient)}
                          className="opacity-0 group-hover:opacity-100 transition-opacity text-gray-400 hover:text-pink-500"
                        >
                          <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                          </svg>
                        </button>
                      </div>
                    )}
                  </td>

                  {/* Language - Hidden on mobile */}
                  <td className="px-6 py-4 whitespace-nowrap hidden md:table-cell">
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800 uppercase tracking-wide">
                      {patient.language}
                    </span>
                  </td>

                  {/* Last Contact - Hidden on tablet */}
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 hidden lg:table-cell">
                    {patient.lastContactAt ? (
                       <span className="text-gray-700">{new Date(patient.lastContactAt).toLocaleDateString()}</span>
                    ) : (
                       <span className="text-gray-400 italic">Never</span>
                    )}
                  </td>

                   {/* Status */}
                   <td className="px-6 py-4 whitespace-nowrap">
                    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                      patient.isActive 
                        ? 'bg-green-100 text-green-800' 
                        : 'bg-gray-100 text-gray-600'
                    }`}>
                      {patient.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>

                  {/* Actions */}
                  <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                    <div className="flex justify-end items-center gap-3">
                      <button
                        onClick={() => onInitiateCall(patient)}
                        className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-full shadow-sm text-white bg-[#4ADE80] hover:bg-[#22c55e] focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-green-500 transition-all transform hover:scale-105"
                      >
                        <svg className="h-4 w-4 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
                        </svg>
                        Call
                      </button>
                      <button
                        onClick={() => onSendMessage(patient)}
                        className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-full shadow-sm text-white bg-[#3B82F6] hover:bg-[#2563EB] focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 transition-all transform hover:scale-105"
                      >
                         <svg className="h-4 w-4 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
                        </svg>
                        Message
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      
      {patients.length === 0 && (
        <div className="text-center py-16 bg-gray-50/30">
          <div className="inline-block p-4 rounded-full bg-gray-100 mb-4 text-gray-400">
            <svg className="h-8 w-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" />
            </svg>
          </div>
          <p className="text-gray-500 font-medium">No patients found</p>
          <p className="text-sm text-gray-400 mt-1">Try adjusting your filters or add a new patient</p>
        </div>
      )}
    </div>
  );
}
