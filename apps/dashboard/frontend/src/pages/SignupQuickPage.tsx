/**
 * /signup/quick — QR discharge onboarding (2026-09-27), a subpage of the
 * public /signup enrollment. Public, no login. Same shell as /signup
 * (SignupEarlyAccess: coral logo, wave top, one white card).
 *
 * The printed discharge handout's QR lands here (/join redirects here). Heather
 * asks one thing at a time, chat-style: first name, then mobile number (+ SMS
 * consent). POST /api/join answers every accepted submission the same way (the
 * heads-up text) and decides server-side whether anything is actually sent.
 */

import { useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';
import {
  JOIN_COPY,
  cleanFirstName,
  formatUsPhone,
  isValidFirstName,
  isValidUsDigits,
  joinErrorMessage,
  normalizeUsDigits,
  toE164,
  type JoinLanguage,
} from '../lib/join-flow';

/** Same palette as SignupEarlyAccess / SignupFunnel. */
const C = {
  coral: '#F27F68',
  deepCoral: '#D2553F',
  sky: '#A7CFF2',
  skyDeep: '#4E7BA6',
  peach: '#FBBAAA',
  lavender: '#BBBAD9',
  dark: '#111111',
  gray: '#4b5563',
  white: '#faf9f5',
  card: '#FFFFFF',
};

type Step = 'name' | 'phone' | 'done' | 'retry';

type ChatLine =
  | { id: string; role: 'assistant'; kind: 'askName' }
  | { id: string; role: 'assistant'; kind: 'askPhone'; name: string }
  | { id: string; role: 'assistant'; kind: 'text'; text: string }
  | { id: string; role: 'user'; text: string };

/** How long Heather "types" before each line appears. */
const TYPING_MS = 650;

function navigate(to: string) {
  if (window.location.pathname !== to) {
    window.history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }
}

function initialLanguage(): JoinLanguage {
  try {
    if (new URLSearchParams(window.location.search).get('lang') === 'es') return 'es';
  } catch {
    // ignore
  }
  return typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('es') ? 'es' : 'en';
}

function WaveTop() {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 h-[90px] overflow-hidden">
      <svg viewBox="0 0 1536 90" fill="none" preserveAspectRatio="none" className="h-full w-full">
        <defs>
          <linearGradient id="sq0" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={C.coral} stopOpacity=".55" />
            <stop offset="50%" stopColor={C.lavender} stopOpacity=".42" />
            <stop offset="100%" stopColor={C.sky} stopOpacity=".52" />
          </linearGradient>
          <linearGradient id="sq1" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={C.peach} stopOpacity=".36" />
            <stop offset="60%" stopColor={C.lavender} stopOpacity=".22" />
            <stop offset="100%" stopColor={C.sky} stopOpacity=".28" />
          </linearGradient>
        </defs>
        <path d="M0 0H1536V22C1400 32,1200 18,960 28C720 38,480 24,240 34C120 38,40 30,0 36Z" fill="url(#sq0)" />
        <path d="M0 0H1536V52C1420 64,1180 50,940 60C700 70,420 54,200 64C100 68,40 60,0 66Z" fill="url(#sq1)" />
      </svg>
    </div>
  );
}

function HeatherBubble({ children }: { children: ReactNode }) {
  return (
    <div className="mb-3 flex justify-start" style={{ animation: 'cc-rise 320ms ease-out' }}>
      <div className="flex max-w-[92%] items-end gap-2.5">
        <img src="/heather-avatar.png" alt="Heather" className="h-8 w-8 shrink-0 rounded-full" />
        <div
          className="min-w-0 rounded-2xl rounded-bl-md px-4 py-3 text-[14px] leading-[1.6]"
          style={{ background: '#F4F7FB', color: C.dark }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="mb-3 flex justify-end" style={{ animation: 'cc-rise 320ms ease-out' }}>
      <div
        className="min-w-0 max-w-[85%] rounded-2xl rounded-br-md px-4 py-2.5 text-[14px] font-medium text-white"
        style={{ background: C.skyDeep }}
      >
        {text}
      </div>
    </div>
  );
}

function TypingBubble() {
  return (
    <HeatherBubble>
      <span className="inline-flex items-center gap-1.5 py-1" aria-label="Heather is typing">
        {[0, 150, 300].map((delay) => (
          <span
            key={delay}
            className="inline-block h-2 w-2 animate-pulse rounded-full"
            style={{ background: `${C.skyDeep}99`, animationDelay: `${delay}ms` }}
          />
        ))}
      </span>
    </HeatherBubble>
  );
}

export default function SignupQuickPage() {
  const [language, setLanguage] = useState<JoinLanguage>(initialLanguage);
  const copy = JOIN_COPY[language];

  const [step, setStep] = useState<Step>('name');
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [typing, setTyping] = useState(true);
  const [nameInput, setNameInput] = useState('');
  const [firstName, setFirstName] = useState('');
  const [phoneDigits, setPhoneDigits] = useState('');
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState(''); // honeypot, never shown
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<number | null>(null);

  const heatherSays = (line: ChatLine) => {
    setTyping(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setTyping(false);
      setLines((current) => [...current, line]);
    }, TYPING_MS);
  };

  const startOver = () => {
    setLines([]);
    setNameInput('');
    setFirstName('');
    setPhoneDigits('');
    setConsent(false);
    setError(null);
    setStep('name');
    heatherSays({ id: 'ask-name', role: 'assistant', kind: 'askName' });
  };

  useEffect(() => {
    heatherSays({ id: 'ask-name', role: 'assistant', kind: 'askName' });
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [lines, typing, step]);

  useEffect(() => {
    if (!typing && (step === 'name' || step === 'phone')) inputRef.current?.focus();
  }, [typing, step]);

  const goHome = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    navigate('/landing');
  };

  const renderAssistant = (line: Extract<ChatLine, { role: 'assistant' }>) => {
    if (line.kind === 'askName') return copy.askName;
    if (line.kind === 'askPhone') return copy.askPhone(line.name);
    return line.text;
  };

  const submitName = () => {
    if (!isValidFirstName(nameInput)) {
      setError(copy.invalidName);
      return;
    }
    const name = cleanFirstName(nameInput);
    setError(null);
    setFirstName(name);
    setLines((current) => [...current, { id: 'name', role: 'user', text: name }]);
    setStep('phone');
    heatherSays({ id: 'ask-phone', role: 'assistant', kind: 'askPhone', name });
  };

  const submitPhone = async () => {
    if (!isValidUsDigits(phoneDigits)) {
      setError(copy.invalidPhone);
      return;
    }
    if (!consent) {
      setError(copy.needConsent);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const response = await fetch(`${getPrimaryApiBaseUrl()}/api/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          firstName,
          phone: toE164(phoneDigits),
          consent: true,
          src: 'discharge',
          language,
          website,
        }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        outcome?: 'registered';
        message?: string;
        error?: string;
      };
      if (!response.ok || !data.outcome) {
        setError(joinErrorMessage(response.status, language, data.error));
        return;
      }
      setLines((current) => [...current, { id: 'phone', role: 'user', text: formatUsPhone(phoneDigits) }]);
      if (data.message) {
        setStep('done');
        heatherSays({ id: 'heads-up', role: 'assistant', kind: 'text', text: data.message });
      } else {
        setStep('retry');
        heatherSays({ id: 'retry', role: 'assistant', kind: 'text', text: copy.notScheduled });
      }
    } catch {
      setError(copy.genericError);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (typing || submitting) return;
    if (step === 'name') submitName();
    else if (step === 'phone') void submitPhone();
  };

  const canSubmit =
    !typing &&
    !submitting &&
    (step === 'name' ? nameInput.trim().length > 0 : step === 'phone' ? phoneDigits.length === 10 && consent : false);

  const inputClass =
    'w-full rounded-xl border border-gray-200 px-3.5 py-2.5 text-[15px] outline-none transition focus:border-[#F27F68]';

  return (
    <div className="relative min-h-screen" style={{ background: C.white, fontFamily: 'Poppins, sans-serif' }}>
      <WaveTop />
      <div className="relative z-10 mx-auto flex min-h-screen w-full max-w-[520px] flex-col px-5 pb-14 pt-10">
        <div className="mb-8 flex items-center justify-between">
          <a href="/landing" onClick={goHome}>
            <img src="/landing-page/medcomm-logo-coral.svg" alt="MedComm" className="h-[30px]" />
          </a>
          {step === 'name' && lines.length <= 1 && (
            <button
              type="button"
              onClick={() => setLanguage(language === 'en' ? 'es' : 'en')}
              className="rounded-full px-3 py-1 text-[12px] font-semibold transition hover:opacity-80"
              style={{ background: `${C.coral}1F`, color: C.deepCoral }}
            >
              {copy.switchLanguage}
            </button>
          )}
        </div>

        <div className="rounded-3xl border border-black/5 p-5 shadow-xl md:p-7" style={{ background: C.card }}>
          <div aria-live="polite">
            {lines.map((line) =>
              line.role === 'user' ? (
                <UserBubble key={line.id} text={line.text} />
              ) : (
                <HeatherBubble key={line.id}>{renderAssistant(line)}</HeatherBubble>
              )
            )}
            {typing && <TypingBubble />}
            <div ref={endRef} />
          </div>

          {step === 'done' && !typing && (
            <p className="mt-3 text-center text-[12px] font-semibold" style={{ color: C.deepCoral }}>
              {copy.emergency}
            </p>
          )}

          {step === 'retry' && !typing && (
            <button
              type="button"
              onClick={startOver}
              className="mt-3 w-full rounded-full py-3 text-[14px] font-semibold text-white transition hover:opacity-90"
              style={{ background: C.deepCoral }}
            >
              {copy.startAgain}
            </button>
          )}

          {(step === 'name' || step === 'phone') && (
            <form onSubmit={handleSubmit} noValidate className="mt-4 flex flex-col gap-3">
              {/* Honeypot: hidden from people and assistive tech; bots fill it. */}
              <input
                type="text"
                name="website"
                value={website}
                onChange={(event) => setWebsite(event.target.value)}
                tabIndex={-1}
                autoComplete="off"
                aria-hidden
                className="absolute -left-[9999px] h-0 w-0 opacity-0"
              />

              {error && (
                <p role="alert" className="rounded-xl px-4 py-2.5 text-[12px] font-medium" style={{ background: '#FBE7E0', color: C.deepCoral }}>
                  {error}
                </p>
              )}

              {step === 'name' ? (
                <input
                  ref={inputRef}
                  key="name"
                  value={nameInput}
                  onChange={(event) => {
                    setNameInput(event.target.value);
                    setError(null);
                  }}
                  placeholder={copy.namePlaceholder}
                  autoComplete="given-name"
                  autoCapitalize="words"
                  enterKeyHint="next"
                  maxLength={80}
                  aria-label={copy.namePlaceholder}
                  disabled={typing}
                  className={inputClass}
                />
              ) : (
                <>
                  <input
                    ref={inputRef}
                    key="phone"
                    type="tel"
                    inputMode="numeric"
                    autoComplete="tel-national"
                    enterKeyHint="send"
                    value={formatUsPhone(phoneDigits)}
                    onChange={(event) => {
                      setPhoneDigits(normalizeUsDigits(event.target.value));
                      setError(null);
                    }}
                    placeholder={copy.phonePlaceholder}
                    aria-label={copy.phonePlaceholder}
                    disabled={typing || submitting}
                    className={inputClass}
                  />
                  <label className="flex cursor-pointer items-start gap-2.5 text-[11px] leading-[1.55]" style={{ color: C.gray }}>
                    <input
                      type="checkbox"
                      checked={consent}
                      onChange={(event) => setConsent(event.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[#D2553F]"
                    />
                    <span>{copy.consent}</span>
                  </label>
                </>
              )}

              <button
                type="submit"
                disabled={!canSubmit}
                className="rounded-full py-3 text-[14px] font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                style={{ background: C.deepCoral }}
              >
                {step === 'name' ? copy.next : submitting ? copy.joining : copy.join}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
