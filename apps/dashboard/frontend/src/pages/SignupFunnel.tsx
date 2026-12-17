/**
 * B2C self-serve enrollment funnel (/signup when FEATURE_B2C_SIGNUP is on).
 *
 * Steps: account → instructions upload (optional) → patient + TCPA consent →
 * family seats (optional) → checkout (Stripe) → success (polls activation).
 *
 * Self-contained: uses its own token storage key (medcommMemberToken) so B2C
 * members never collide with the clinician app's authToken/api.ts session.
 * Brand: same palette/motifs as the landing page (Poppins, waves, coral CTA).
 */

import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import PasswordInput from '../components/PasswordInput';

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
  sage: '#4E8C73',
};

const TOKEN_KEY = 'medcommMemberToken';

type Step = 'account' | 'upload' | 'patient' | 'seats' | 'checkout' | 'success';
const STEP_ORDER: Step[] = ['account', 'upload', 'patient', 'seats', 'checkout'];
const STEP_LABELS: Record<Step, string> = {
  account: 'Account',
  upload: 'Instructions',
  patient: 'Patient',
  seats: 'Family',
  checkout: 'Checkout',
  success: 'Done',
};

async function apiFetch<T>(
  path: string,
  opts: { method?: string; body?: unknown; form?: FormData } = {}
): Promise<T> {
  const token = localStorage.getItem(TOKEN_KEY);
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, {
    method: opts.method ?? (opts.body !== undefined || opts.form ? 'POST' : 'GET'),
    headers,
    body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(data?.error || 'Something went wrong. Please try again.');
  }
  return data;
}

function WaveTop() {
  return (
    <div className="absolute inset-x-0 top-0 h-[90px] overflow-hidden pointer-events-none">
      <svg viewBox="0 0 1536 90" fill="none" preserveAspectRatio="none" className="w-full h-full">
        <defs>
          <linearGradient id="sf0" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={C.coral} stopOpacity=".55" />
            <stop offset="50%" stopColor={C.lavender} stopOpacity=".42" />
            <stop offset="100%" stopColor={C.sky} stopOpacity=".52" />
          </linearGradient>
          <linearGradient id="sf1" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={C.peach} stopOpacity=".36" />
            <stop offset="60%" stopColor={C.lavender} stopOpacity=".22" />
            <stop offset="100%" stopColor={C.sky} stopOpacity=".28" />
          </linearGradient>
        </defs>
        <path d="M0 0H1536V22C1400 32,1200 18,960 28C720 38,480 24,240 34C120 38,40 30,0 36Z" fill="url(#sf0)" />
        <path d="M0 0H1536V52C1420 64,1180 50,940 60C700 70,420 54,200 64C100 68,40 60,0 66Z" fill="url(#sf1)" />
      </svg>
    </div>
  );
}

function Field({
  label,
  type = 'text',
  value,
  onChange,
  placeholder,
  required,
}: {
  label: string;
  type?: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  required?: boolean;
}) {
  return (
    <div>
      <label className="mb-1 block text-[11px] font-medium" style={{ color: C.dark }}>
        {label}
      </label>
      {type === 'password' ? (
        <PasswordInput
        required={required}
        value={value}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-xl border border-gray-200 px-3.5 py-2.5 text-[13px] transition focus:border-[#F27F68] focus:outline-none"
        style={{ background: C.grayLight }}
        />
      ) : (
        <input
          type={type}
        required={required}
        value={value}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-xl border border-gray-200 px-3.5 py-2.5 text-[13px] transition focus:border-[#F27F68] focus:outline-none"
        style={{ background: C.grayLight }}
        />
      )}
    </div>
  );
}

function PrimaryButton({ label, busy, onClick, disabled }: { label: string; busy?: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy || disabled}
      className="mt-4 w-full rounded-xl py-3 text-[14px] font-semibold transition hover:opacity-90 disabled:opacity-50"
      style={{ background: C.coral, color: C.dark }}
    >
      {busy ? 'One moment…' : label}
    </button>
  );
}

function SkipLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="mt-3 w-full text-center text-[12px] font-semibold hover:opacity-70 transition" style={{ color: C.skyDeep }}>
      {label}
    </button>
  );
}

type SeatDraft = { name: string; phone: string; relationship: string };

export default function SignupFunnel() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const [step, setStep] = useState<Step>('account');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Account
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [legalAccepted, setLegalAccepted] = useState(false);

  // Upload
  const [parsedContext, setParsedContext] = useState<Record<string, unknown> | null>(null);
  const [uploadName, setUploadName] = useState<string | null>(null);

  // Patient
  const [relationship, setRelationship] = useState<'self' | 'family'>('family');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [language, setLanguage] = useState<'en' | 'es'>('en');
  const [tcpaAccepted, setTcpaAccepted] = useState(false);

  // Seats
  const [seats, setSeats] = useState<SeatDraft[]>([]);

  // Checkout / success
  const [plan, setPlan] = useState<'individual_monthly' | 'individual_annual'>('individual_monthly');
  const [subscriptionStatus, setSubscriptionStatus] = useState<string | null>(null);

  // Resume + Stripe return handling.
  useEffect(() => {
    const checkout = params.get('checkout');
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return;
    apiFetch<{ patient: { firstName: string } | null; subscription: { status: string } | null }>(
      '/api/signup/status'
    )
      .then((status) => {
        if (checkout === 'success' || status.subscription) {
          setStep('success');
          setSubscriptionStatus(status.subscription?.status ?? null);
        } else if (checkout === 'cancelled') {
          setStep(status.patient ? 'checkout' : 'patient');
        } else if (status.patient) {
          setStep('seats');
        } else {
          setStep('upload');
        }
      })
      .catch(() => {
        // Stale token — restart cleanly.
        localStorage.removeItem(TOKEN_KEY);
      });
  }, [params]);

  // Success polling until the webhook lands.
  useEffect(() => {
    if (step !== 'success' || (subscriptionStatus && ['trialing', 'active'].includes(subscriptionStatus))) return;
    let attempts = 0;
    const id = window.setInterval(async () => {
      attempts += 1;
      try {
        const status = await apiFetch<{ subscription: { status: string } | null }>('/api/signup/status');
        if (status.subscription) setSubscriptionStatus(status.subscription.status);
        if (status.subscription && ['trialing', 'active'].includes(status.subscription.status)) {
          window.clearInterval(id);
        }
      } catch {
        // keep polling quietly
      }
      if (attempts >= 20) window.clearInterval(id);
    }, 3000);
    return () => window.clearInterval(id);
  }, [step, subscriptionStatus]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const submitAccount = () =>
    run(async () => {
      const result = await apiFetch<{ token: string }>('/api/signup/account', {
        body: { name, email, password, termsAccepted: legalAccepted, privacyAccepted: legalAccepted },
      });
      localStorage.setItem(TOKEN_KEY, result.token);
      setStep('upload');
    });

  const submitUpload = (file: File) =>
    run(async () => {
      const form = new FormData();
      form.append('file', file);
      const result = await apiFetch<{ parsed: Record<string, unknown>; suggestions?: Record<string, unknown> }>(
        '/api/signup/discharge-preview',
        { form }
      );
      setParsedContext(result.parsed ?? null);
      setUploadName(file.name);
      const s = result.suggestions ?? {};
      if (typeof s.firstName === 'string' && !firstName) setFirstName(s.firstName);
      if (typeof s.lastName === 'string' && !lastName) setLastName(s.lastName);
      if (s.language === 'es') setLanguage('es');
      setStep('patient');
    });

  const submitPatient = () =>
    run(async () => {
      await apiFetch('/api/signup/patient', {
        body: {
          firstName,
          lastName,
          phone,
          language,
          relationship,
          caseContext: parsedContext ?? undefined,
          tcpaAccepted,
        },
      });
      setStep('seats');
    });

  const submitSeats = () =>
    run(async () => {
      const valid = seats.filter((s) => s.name.trim() && s.phone.trim());
      if (valid.length > 0) {
        await apiFetch('/api/signup/seats', { body: { seats: valid } });
      }
      setStep('checkout');
    });

  const submitCheckout = () =>
    run(async () => {
      const result = await apiFetch<{ url: string }>('/api/signup/checkout', { body: { plan } });
      window.location.href = result.url;
    });

  const stepIndex = STEP_ORDER.indexOf(step === 'success' ? 'checkout' : step);

  return (
    <div className="relative min-h-screen" style={{ background: C.white, fontFamily: 'Poppins, sans-serif' }}>
      <WaveTop />
      <div className="relative z-10 mx-auto flex min-h-screen w-full max-w-[560px] flex-col px-5 pb-14 pt-10">
        <a href="/landing" className="mx-auto mb-8">
          <img src="/landing-page/medcomm-logo-coral.svg" alt="MedComm" className="h-[30px]" />
        </a>

        {/* progress */}
        {step !== 'success' && (
          <div className="mb-6 flex items-center justify-center gap-2">
            {STEP_ORDER.map((s, i) => (
              <div key={s} className="flex items-center gap-2">
                <div
                  className="flex h-7 items-center rounded-full px-3 text-[11px] font-semibold transition-all"
                  style={
                    i === stepIndex
                      ? { background: C.coral, color: C.dark }
                      : i < stepIndex
                        ? { background: '#E5F0EA', color: C.sage }
                        : { background: C.grayLight, color: C.gray }
                  }
                >
                  {STEP_LABELS[s]}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="rounded-3xl border border-black/5 p-7 shadow-xl md:p-9" style={{ background: C.card }}>
          {error && (
            <p className="mb-4 rounded-xl px-4 py-2.5 text-[12px] font-medium" style={{ background: '#FBE7E0', color: C.deepCoral }}>
              {error}
            </p>
          )}

          {step === 'account' && (
            <>
              <h1 className="text-[22px] font-bold leading-[1.2]" style={{ color: C.dark }}>
                Create your account
              </h1>
              <p className="mt-1.5 text-[12.5px] leading-[1.6]" style={{ color: C.gray }}>
                Try Heather free for 7 days. Then $39/month. 5 seats included.
              </p>
              <div className="mt-5 flex flex-col gap-3">
                <Field label="Your name" value={name} onChange={setName} placeholder="Maria Alvarez" required />
                <Field label="Email" type="email" value={email} onChange={setEmail} placeholder="maria@example.com" required />
                <Field label="Password (8+ characters)" type="password" value={password} onChange={setPassword} required />
                <label className="mt-1 flex items-start gap-2.5 text-[12px] leading-[1.55]" style={{ color: C.gray }}>
                  <input type="checkbox" checked={legalAccepted} onChange={(e) => setLegalAccepted(e.target.checked)} className="mt-[2px]" />
                  <span>
                    I agree to the{' '}
                    <a href="/legal/terms.html" target="_blank" rel="noreferrer" className="underline" style={{ color: C.skyDeep }}>
                      Terms of Use
                    </a>{' '}
                    and{' '}
                    <a href="/legal/privacy.html" target="_blank" rel="noreferrer" className="underline" style={{ color: C.skyDeep }}>
                      Privacy Policy
                    </a>
                    .
                  </span>
                </label>
              </div>
              <PrimaryButton label="Continue" busy={busy} disabled={!name || !email || password.length < 8 || !legalAccepted} onClick={submitAccount} />
            </>
          )}

          {step === 'upload' && (
            <>
              <h1 className="text-[22px] font-bold leading-[1.2]" style={{ color: C.dark }}>
                Add the discharge instructions
              </h1>
              <p className="mt-1.5 text-[12.5px] leading-[1.6]" style={{ color: C.gray }}>
                Upload a photo, PDF, or document of the hospital&apos;s discharge or care instructions. Heather uses it to
                explain the plan in plain language and tailor every check-in. You can add it later, too.
              </p>
              <label
                className="mt-5 flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-9 text-center transition hover:opacity-80"
                style={{ borderColor: C.sky, background: C.elevated }}
              >
                <span className="text-[13px] font-semibold" style={{ color: C.skyDeep }}>
                  {busy ? 'Reading the instructions…' : uploadName ? `Uploaded: ${uploadName}` : 'Tap to choose a file'}
                </span>
                <span className="mt-1 text-[11px]" style={{ color: C.gray }}>
                  PDF, photo, or scan · up to 8 MB
                </span>
                <input
                  type="file"
                  accept=".pdf,.png,.jpg,.jpeg,.txt,.doc,.docx"
                  className="hidden"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) submitUpload(file);
                  }}
                />
              </label>
              <SkipLink label="Skip for now, add it later" onClick={() => setStep('patient')} />
            </>
          )}

          {step === 'patient' && (
            <>
              <h1 className="text-[22px] font-bold leading-[1.2]" style={{ color: C.dark }}>
                Who will Heather care for?
              </h1>
              <div className="mt-4 inline-flex rounded-full p-1" style={{ background: C.elevated }}>
                {(
                  [
                    ['self', 'Myself'],
                    ['family', 'A loved one'],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setRelationship(value)}
                    className="rounded-full px-4 py-1.5 text-[12px] font-semibold transition"
                    style={relationship === value ? { background: C.coral, color: C.dark } : { background: 'transparent', color: C.skyDeep }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3">
                <Field label="Patient first name" value={firstName} onChange={setFirstName} required />
                <Field label="Patient last name" value={lastName} onChange={setLastName} required />
              </div>
              <div className="mt-3 flex flex-col gap-3">
                <Field label="Patient phone (US): Heather calls this number" type="tel" value={phone} onChange={setPhone} placeholder="(347) 555-0134" required />
                <div>
                  <label className="mb-1 block text-[11px] font-medium" style={{ color: C.dark }}>
                    Preferred language
                  </label>
                  <select
                    value={language}
                    onChange={(e) => setLanguage(e.target.value === 'es' ? 'es' : 'en')}
                    className="w-full rounded-xl border border-gray-200 px-3.5 py-2.5 text-[13px] focus:border-[#F27F68] focus:outline-none"
                    style={{ background: C.grayLight, color: C.dark }}
                  >
                    <option value="en">English</option>
                    <option value="es">Español</option>
                  </select>
                </div>
                <label className="mt-1 flex items-start gap-2.5 text-[12px] leading-[1.55]" style={{ color: C.gray }}>
                  <input type="checkbox" checked={tcpaAccepted} onChange={(e) => setTcpaAccepted(e.target.checked)} className="mt-[2px]" />
                  <span>
                    I consent to receive automated calls and texts from Heather (including an AI-generated voice) at the
                    number above, and to calls being recorded, as described in the{' '}
                    <a href="/legal/consent.html" target="_blank" rel="noreferrer" className="underline" style={{ color: C.skyDeep }}>
                      Communications &amp; Recording Consent
                    </a>
                    . I&apos;m authorized to enroll this number.
                  </span>
                </label>
              </div>
              <PrimaryButton
                label="Continue"
                busy={busy}
                disabled={!firstName || !lastName || !phone || !tcpaAccepted}
                onClick={submitPatient}
              />
            </>
          )}

          {step === 'seats' && (
            <>
              <h1 className="text-[22px] font-bold leading-[1.2]" style={{ color: C.dark }}>
                Keep the family in the loop
              </h1>
              <p className="mt-1.5 text-[12.5px] leading-[1.6]" style={{ color: C.gray }}>
                Up to 4 family members get a simple summary after every call. And an instant alert if Heather spots a
                red flag. Make sure they expect the texts.
              </p>
              <div className="mt-4 flex flex-col gap-4">
                {seats.map((seat, index) => (
                  <div key={index} className="rounded-2xl border border-black/5 p-4" style={{ background: C.grayLight }}>
                    <div className="grid grid-cols-2 gap-3">
                      <Field label="Name" value={seat.name} onChange={(v) => setSeats(seats.map((s, i) => (i === index ? { ...s, name: v } : s)))} />
                      <Field label="Phone (US)" type="tel" value={seat.phone} onChange={(v) => setSeats(seats.map((s, i) => (i === index ? { ...s, phone: v } : s)))} />
                    </div>
                    <div className="mt-3 flex items-end justify-between gap-3">
                      <div className="flex-1">
                        <Field label="Relationship (optional)" value={seat.relationship} onChange={(v) => setSeats(seats.map((s, i) => (i === index ? { ...s, relationship: v } : s)))} placeholder="Daughter" />
                      </div>
                      <button type="button" onClick={() => setSeats(seats.filter((_, i) => i !== index))} className="pb-2.5 text-[11px] font-semibold hover:opacity-70" style={{ color: C.deepCoral }}>
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
                {seats.length < 4 && (
                  <button
                    type="button"
                    onClick={() => setSeats([...seats, { name: '', phone: '', relationship: '' }])}
                    className="rounded-2xl border-2 border-dashed py-3 text-[12.5px] font-semibold transition hover:opacity-80"
                    style={{ borderColor: C.sky, color: C.skyDeep, background: C.elevated }}
                  >
                    + Add a family member
                  </button>
                )}
              </div>
              <PrimaryButton label="Continue" busy={busy} onClick={submitSeats} />
              {seats.length === 0 && <SkipLink label="Skip, I'll add family later" onClick={() => setStep('checkout')} />}
            </>
          )}

          {step === 'checkout' && (
            <>
              <h1 className="text-[22px] font-bold leading-[1.2]" style={{ color: C.dark }}>
                Start your 7-day free trial
              </h1>
              <p className="mt-1.5 text-[12.5px] leading-[1.6]" style={{ color: C.gray }}>
                Founding-family price, locked in for as long as you stay. Cancel anytime.
              </p>
              <div className="mt-5 grid grid-cols-2 gap-3">
                {(
                  [
                    ['individual_monthly', '$39', '/month', 'founding price'],
                    ['individual_annual', '$390', '/year', '2 months free'],
                  ] as const
                ).map(([value, price, unit, note]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setPlan(value)}
                    className="rounded-2xl border-2 p-4 text-left transition"
                    style={{
                      borderColor: plan === value ? C.coral : 'rgba(0,0,0,.08)',
                      background: plan === value ? '#FFF6F3' : C.card,
                    }}
                  >
                    <span className="block text-[24px] font-bold leading-none" style={{ color: C.deepCoral }}>
                      {price}
                      <span className="text-[12px] font-medium" style={{ color: C.gray }}>
                        {unit}
                      </span>
                    </span>
                    <span className="mt-1 block text-[11px] font-medium" style={{ color: C.gray }}>
                      {note}
                    </span>
                  </button>
                ))}
              </div>
              <PrimaryButton label="Start my free trial" busy={busy} onClick={submitCheckout} />
              <p className="mt-3 text-center text-[11px]" style={{ color: C.gray }}>
                Payments handled by Stripe. Your card isn&apos;t charged until the trial ends.
              </p>
            </>
          )}

          {step === 'success' && (
            <div className="text-center">
              <img src="/heather-avatar.png" alt="" className="mx-auto mb-4 h-16 w-16 rounded-full" />
              <h1 className="text-[22px] font-bold leading-[1.2]" style={{ color: C.dark }}>
                {subscriptionStatus && ['trialing', 'active'].includes(subscriptionStatus)
                  ? 'Welcome to the family.'
                  : 'Almost there…'}
              </h1>
              <p className="mx-auto mt-2.5 max-w-[380px] text-[13px] leading-[1.65]" style={{ color: C.gray }}>
                {subscriptionStatus && ['trialing', 'active'].includes(subscriptionStatus)
                  ? `${firstName || 'Your loved one'} is enrolled. Heather will send a hello text and schedule her first check-in call shortly. Family members you added will get a summary after every call.`
                  : 'Confirming your enrollment with our payment provider. This usually takes a few seconds.'}
              </p>
              <p className="mt-5 text-[11px]" style={{ color: C.gray }}>
                Questions? <a href="mailto:royi@medcomm.app" className="underline" style={{ color: C.skyDeep }}>royi@medcomm.app</a> · In an
                emergency, always call 911.
              </p>
            </div>
          )}
        </div>

        <p className="mt-6 text-center text-[11px]" style={{ color: C.gray }}>
          <a href="/legal/terms.html" className="underline hover:opacity-70" style={{ color: C.skyDeep }}>Terms</a> ·{' '}
          <a href="/legal/privacy.html" className="underline hover:opacity-70" style={{ color: C.skyDeep }}>Privacy</a> ·{' '}
          <a href="/legal/consent.html" className="underline hover:opacity-70" style={{ color: C.skyDeep }}>Communications consent</a>
        </p>
      </div>
    </div>
  );
}
