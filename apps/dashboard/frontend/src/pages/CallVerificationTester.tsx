/**
 * Call Verification Tester
 * Demo page to send Heather onboarding SMS using name + phone
 */

import React, { useState } from 'react';
import { MessageSquare, AlertCircle, CheckCircle2, Loader, ChevronRight } from 'lucide-react';
import { api } from '../api';
import { useTelephony } from '../lib/telephony';

type Step = 'name' | 'phone' | 'sending' | 'success';

export default function CallVerificationTester() {
  const [step, setStep] = useState<Step>('name');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [loading, setLoading] = useState(false);
  // Phone off for this site (TELEPHONY=off, WCM Phase I).
  const telephony = useTelephony();
  const [error, setError] = useState<string | null>(null);

  const handleNameSubmit = () => {
    if (!fullName.trim()) {
      setError('Please enter your name');
      return;
    }
    setError(null);
    setStep('phone');
  };

  const handlePhoneSubmit = async () => {
    if (!phone.trim()) {
      setError('Please enter a phone number');
      return;
    }

    try {
      setLoading(true);
      setError(null);
      setStep('sending');

      const nameParts = fullName.trim().split(/\s+/);
      const firstName = nameParts[0];
      const lastName = nameParts.slice(1).join(' ') || '';

      const result = await sendVerificationSMS({
        phone: phone.trim(),
        firstName,
        lastName,
      });

      void result;
      setStep('success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send text');
      setStep('phone');
    } finally {
      setLoading(false);
    }
  };

  const handleBack = () => {
    setError(null);
    if (step === 'phone') {
      setStep('name');
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#AFCFF1] to-[#FDB6AA] p-6">
      <div className="mx-auto max-w-md rounded-lg bg-white p-8 shadow-lg">
        {step === 'name' && (
          <>
            <div className="mb-6">
              <h1 className="text-2xl font-bold text-slate-800 flex items-center gap-2">
                <MessageSquare size={28} />
                Heather Onboarding Text
              </h1>
              <p className="mt-2 text-sm text-slate-600">
                Let&apos;s get started. What&apos;s your name?
              </p>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Full Name
                </label>
                <input
                  type="text"
                  placeholder="John Doe"
                  value={fullName}
                  onChange={(e) => {
                    setFullName(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      handleNameSubmit();
                    }
                  }}
                  autoFocus
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>

              {error && (
                <div className="flex items-start gap-3 p-3 bg-red-50 border border-red-200 rounded-lg">
                  <AlertCircle size={20} className="text-red-600 mt-0.5 flex-shrink-0" />
                  <p className="text-sm text-red-800">{error}</p>
                </div>
              )}

              <button
                onClick={handleNameSubmit}
                disabled={!fullName.trim()}
                className="w-full px-4 py-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:bg-slate-300 flex items-center justify-center gap-2"
              >
                Next
                <ChevronRight size={18} />
              </button>
            </div>
          </>
        )}

        {step === 'phone' && (
          <>
            <div className="mb-6">
              <h1 className="text-2xl font-bold text-slate-800 flex items-center gap-2">
                <MessageSquare size={28} />
                Your Phone Number
              </h1>
              <p className="mt-2 text-sm text-slate-600">
                Thanks, {fullName.split(/\s+/)[0]}! What&apos;s the best phone number to text?
              </p>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Phone Number
                </label>
                <input
                  type="tel"
                  placeholder="+1 (555) 123-4567"
                  value={phone}
                  onChange={(e) => {
                    setPhone(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void handlePhoneSubmit();
                    }
                  }}
                  autoFocus
                  disabled={loading}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100"
                />
              </div>

              {error && (
                <div className="flex items-start gap-3 p-3 bg-red-50 border border-red-200 rounded-lg">
                  <AlertCircle size={20} className="text-red-600 mt-0.5 flex-shrink-0" />
                  <p className="text-sm text-red-800">{error}</p>
                </div>
              )}

              <div className="flex gap-3">
                <button
                  onClick={handleBack}
                  disabled={loading}
                  className="flex-1 px-4 py-2 bg-slate-200 text-slate-800 rounded-lg font-medium hover:bg-slate-300 disabled:bg-slate-100"
                >
                  Back
                </button>
                <button
                  onClick={() => {
                    void handlePhoneSubmit();
                  }}
                  disabled={loading || !phone.trim() || telephony.off}
                  title={telephony.reason ?? undefined}
                  className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:bg-slate-300 flex items-center justify-center gap-2"
                >
                  {loading ? (
                    <>
                      <Loader size={18} className="animate-spin" />
                      Sending...
                    </>
                  ) : (
                    <>
                      Send Onboarding Text
                      <ChevronRight size={18} />
                    </>
                  )}
                </button>
              </div>
            </div>
          </>
        )}

        {step === 'sending' && (
          <>
            <div className="mb-6 text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-blue-100 mx-auto mb-4">
                <Loader size={32} className="text-blue-600 animate-spin" />
              </div>
              <h2 className="text-xl font-bold text-slate-800">Sending Text...</h2>
              <p className="mt-2 text-sm text-slate-600">
                Sending onboarding text to {fullName} at {phone}
              </p>
            </div>
          </>
        )}

        {step === 'success' && (
          <>
            <div className="mb-6 text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-green-100 mx-auto mb-4">
                <CheckCircle2 size={32} className="text-green-600" />
              </div>
              <h2 className="text-xl font-bold text-slate-800">{fullName}</h2>
            </div>

            {/* {messageInfo && (
              
            )} */}

            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mb-6">
              <p className="text-sm text-blue-900">
                <strong>What happens next:</strong> Welcome, you will receive a call in 5 minutes.
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Send onboarding text with phone and name
 */
async function sendVerificationSMS(params: {
  phone: string;
  firstName: string;
  lastName: string;
}): Promise<{
  patientId: string;
  deliveryStatus: string;
}> {
  const result = await api.request<{
    patientId: string;
    deliveryStatus: string;
  }>('/api/voice/verification-call', {
    method: 'POST',
    body: JSON.stringify({
      phone: params.phone,
      firstName: params.firstName,
      lastName: params.lastName,
    }),
  });

  return {
    patientId: result.patientId,
    deliveryStatus: result.deliveryStatus,
  };
}
