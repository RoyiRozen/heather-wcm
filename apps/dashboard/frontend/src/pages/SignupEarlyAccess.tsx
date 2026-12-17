/**
 * Individual & Family — founding-family signup (/signup while the full funnel
 * flag is off). Posts to /api/signup/early-access: stores the lead and fires
 * Heather's welcome SMS immediately. Phone is required.
 *
 * Microcopy rules (Royi, July 4): short lines, plain words, no em dashes,
 * lead with the free trial.
 */

import { useState, type ChangeEvent, type FormEvent, type MouseEvent } from 'react';

const C = {
  coral: '#F27F68',
  deepCoral: '#D2553F',
  sky: '#A7CFF2',
  skyDeep: '#4E7BA6',
  peach: '#FBBAAA',
  lavender: '#BBBAD9',
  elevated: '#EAF6FF',
  dark: '#111111',
  gray: '#4b5563',
  grayLight: '#F7F7F8',
  white: '#faf9f5',
  card: '#FFFFFF',
};

function navigate(to: string) {
  if (window.location.pathname !== to) {
    window.history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }
}

function WaveTop() {
  return (
    <div className="absolute inset-x-0 top-0 h-[90px] overflow-hidden pointer-events-none">
      <svg viewBox="0 0 1536 90" fill="none" preserveAspectRatio="none" className="w-full h-full">
        <defs>
          <linearGradient id="su0" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={C.coral} stopOpacity=".55" />
            <stop offset="50%" stopColor={C.lavender} stopOpacity=".42" />
            <stop offset="100%" stopColor={C.sky} stopOpacity=".52" />
          </linearGradient>
          <linearGradient id="su1" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={C.peach} stopOpacity=".36" />
            <stop offset="60%" stopColor={C.lavender} stopOpacity=".22" />
            <stop offset="100%" stopColor={C.sky} stopOpacity=".28" />
          </linearGradient>
        </defs>
        <path d="M0 0H1536V22C1400 32,1200 18,960 28C720 38,480 24,240 34C120 38,40 30,0 36Z" fill="url(#su0)" />
        <path d="M0 0H1536V52C1420 64,1180 50,940 60C700 70,420 54,200 64C100 68,40 60,0 66Z" fill="url(#su1)" />
      </svg>
    </div>
  );
}

type SignupForm = { name: string; email: string; phone: string };

export default function SignupEarlyAccess() {
  const [form, setForm] = useState<SignupForm>({ name: '', email: '', phone: '' });
  const [textsConsent, setTextsConsent] = useState(false);
  const [done, setDone] = useState<'registered' | 'already_registered' | null>(null);
  const [smsSent, setSmsSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setField = (key: keyof SignupForm) => (event: ChangeEvent<HTMLInputElement>) => {
    setForm((current) => ({ ...current, [key]: event.target.value }));
  };

  const goHome = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    navigate('/landing');
    window.scrollTo({ top: 0 });
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/signup/early-access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, textsConsent }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        status?: 'registered' | 'already_registered';
        smsSent?: boolean;
        error?: string;
      };
      if (response.ok && data.status) {
        setDone(data.status);
        setSmsSent(Boolean(data.smsSent));
        return;
      }
      setError(data.error || 'We could not save your signup. Please try again.');
    } catch {
      setError('We could not reach our server. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const firstName = form.name.trim().split(' ')[0] || 'friend';

  return (
    <div className="relative min-h-screen" style={{ background: C.white, fontFamily: 'Poppins, sans-serif' }}>
      <WaveTop />
      <div className="relative z-10 mx-auto flex min-h-screen w-full max-w-[520px] flex-col px-5 pb-14 pt-10">
        <a href="/landing" onClick={goHome} className="mx-auto mb-10">
          <img src="/landing-page/medcomm-logo-coral.svg" alt="MedComm" className="h-[30px]" />
        </a>

        <div className="rounded-3xl border border-black/5 p-7 shadow-xl md:p-9" style={{ background: C.card }}>
          {done ? (
            <div className="text-center">
              <img src="/heather-avatar.png" alt="" className="mx-auto mb-4 h-16 w-16 rounded-full" />
              {done === 'already_registered' ? (
                <>
                  <p className="text-[17px] font-bold mb-2" style={{ color: C.dark }}>
                    You&apos;re already on the list.
                  </p>
                  <p className="text-[13px] leading-[1.6]" style={{ color: C.gray }}>
                    Heather will text you the moment your free trial is ready.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-[17px] font-bold mb-2" style={{ color: C.dark }}>
                    {smsSent ? `Check your phone, ${firstName} 📱` : `You're in, ${firstName}.`}
                  </p>
                  <p className="text-[13px] leading-[1.6]" style={{ color: C.gray }}>
                    {smsSent
                      ? 'Heather just sent you a hello text. Save her number.'
                      : 'Heather will text you shortly.'}
                    <br />
                    She&apos;ll text again the moment your free trial is ready to start.
                  </p>
                </>
              )}
              <a
                href="/landing"
                onClick={goHome}
                className="mt-6 inline-block text-[13px] font-semibold hover:opacity-70 transition"
                style={{ color: C.skyDeep }}
              >
                &larr; Back to MedComm
              </a>
            </div>
          ) : (
            <>
              <span
                className="inline-block rounded-full px-3 py-1 text-[11px] font-semibold"
                style={{ background: `${C.coral}1F`, color: C.deepCoral }}
              >
                Founding families
              </span>
              <h1 className="mt-3 text-[24px] md:text-[28px] font-bold leading-[1.15]" style={{ color: C.dark }}>
                Try Heather free for 7 days.
              </h1>
              <p className="mt-2.5 text-[13px] leading-[1.65]" style={{ color: C.gray }}>
                Daily check-in calls after discharge. Reminders. Family alerts. In 15+ languages. No app needed.
              </p>
              {error && (
                <p className="mt-4 rounded-xl px-4 py-2.5 text-[12px] font-medium" style={{ background: '#FBE7E0', color: C.deepCoral }}>
                  {error}
                </p>
              )}
              <form onSubmit={submit} className="mt-5 flex flex-col gap-3">
                {(
                  [
                    { key: 'name', label: 'Your name', type: 'text', placeholder: 'Maria Alvarez' },
                    { key: 'email', label: 'Email', type: 'email', placeholder: 'maria@example.com' },
                    { key: 'phone', label: 'Phone. Heather texts you here', type: 'tel', placeholder: '(347) 555-0134' },
                  ] as Array<{ key: keyof SignupForm; label: string; type: string; placeholder: string }>
                ).map((field) => (
                  <div key={field.key}>
                    <label className="mb-1 block text-[11px] font-medium" style={{ color: C.dark }}>
                      {field.label}
                    </label>
                    <input
                      type={field.type}
                      required
                      value={form[field.key]}
                      onChange={setField(field.key)}
                      placeholder={field.placeholder}
                      className="w-full rounded-xl border border-gray-200 px-3.5 py-2.5 text-[13px] transition focus:border-[#F27F68] focus:outline-none"
                      style={{ background: C.grayLight }}
                    />
                  </div>
                ))}
                <label className="mt-1 flex items-start gap-2.5 text-[12px] leading-[1.55]" style={{ color: C.gray }}>
                  <input
                    type="checkbox"
                    checked={textsConsent}
                    onChange={(e) => setTextsConsent(e.target.checked)}
                    className="mt-[2px]"
                    required
                  />
                  <span>
                    I agree to the{' '}
                    <a href="/legal/terms.html" target="_blank" rel="noreferrer" className="underline" style={{ color: C.skyDeep }}>
                      Terms
                    </a>{' '}
                    and to{' '}
                    <a href="/legal/consent.html" target="_blank" rel="noreferrer" className="underline" style={{ color: C.skyDeep }}>
                      texts from Heather
                    </a>
                    .
                  </span>
                </label>
                <button
                  type="submit"
                  disabled={busy || !textsConsent}
                  className="mt-2 w-full rounded-xl py-3 text-[14px] font-semibold transition hover:opacity-90 disabled:opacity-50"
                  style={{ background: C.coral, color: C.dark }}
                >
                  {busy ? 'One moment…' : 'Start my free trial'}
                </button>
              </form>
              <p className="mt-4 text-center text-[11px] leading-[1.6]" style={{ color: C.gray }}>
                Free for 7 days. Then $39/month. Cancel anytime.
                <br />
                Heather supports your care plan. She does not diagnose or prescribe. In an emergency, call 911.
              </p>
            </>
          )}
        </div>

        <p className="mt-6 text-center text-[11px]" style={{ color: C.gray }}>
          <a href="/legal/terms.html" className="underline hover:opacity-70" style={{ color: C.skyDeep }}>Terms</a> ·{' '}
          <a href="/legal/privacy.html" className="underline hover:opacity-70" style={{ color: C.skyDeep }}>Privacy</a> ·{' '}
          <a href="/legal/consent.html" className="underline hover:opacity-70" style={{ color: C.skyDeep }}>Texts &amp; calls consent</a>
        </p>
      </div>
    </div>
  );
}
