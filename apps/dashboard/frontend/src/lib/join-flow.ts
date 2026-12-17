/**
 * QR discharge onboarding (/signup/quick; /join redirects) — the pure halves of the page: US phone
 * masking, first-name checks, the QR target URL and the copy. The server
 * (apps/api/src/routes/join.ts) is the authority on validation; these only give
 * quick feedback while typing. Phone helpers mirror consumer-web's api.ts.
 */

export type JoinLanguage = 'en' | 'es';

/** Keep at most 10 US digits, dropping a leading country code 1. */
export function normalizeUsDigits(input: string): string {
  let digits = input.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits.slice(0, 10);
}

/** "(212) 555-0147" as the person types. */
export function formatUsPhone(digits: string): string {
  const d = normalizeUsDigits(digits);
  if (d.length === 0) return '';
  if (d.length < 4) return `(${d}`;
  if (d.length < 7) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

/** A dialable NANP number: 10 digits, area code and exchange never start with 0 or 1. */
export function isValidUsDigits(digits: string): boolean {
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits);
}

export function toE164(digits: string): string {
  return `+1${normalizeUsDigits(digits)}`;
}

const FIRST_NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u;
export const MAX_FIRST_NAME = 80;

export function cleanFirstName(input: string): string {
  return input.trim().replace(/\s+/g, ' ');
}

export function isValidFirstName(input: string): boolean {
  const name = cleanFirstName(input);
  return name.length > 0 && name.length <= MAX_FIRST_NAME && FIRST_NAME_PATTERN.test(name);
}

export const SIGNUP_QUICK_PATH = '/signup/quick';
export const SIGNUP_QUICK_HANDOUT_PATH = '/signup/quick/handout';

/** Old printed /join links land on the new page, query (src, lang) kept. */
export function redirectTargetForLegacyJoin(pathname: string, search: string): string | null {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/join') return `${SIGNUP_QUICK_PATH}${search}`;
  if (path === '/join/handout') return `${SIGNUP_QUICK_HANDOUT_PATH}${search}`;
  return null;
}

/**
 * The one URL every printed QR encodes. VITE_PUBLIC_JOIN_BASE_URL wins so a
 * handout printed from localhost still opens on a phone.
 */
export function buildJoinUrl(configuredBase: string | undefined, fallbackOrigin: string): string {
  const base = (configuredBase?.trim() || fallbackOrigin).replace(/\/+$/, '');
  return `${base}${SIGNUP_QUICK_PATH}?src=discharge`;
}

export const JOIN_COPY: Record<JoinLanguage, {
  brand: string;
  askName: string;
  askPhone: (name: string) => string;
  namePlaceholder: string;
  phonePlaceholder: string;
  next: string;
  join: string;
  joining: string;
  consent: string;
  invalidName: string;
  invalidPhone: string;
  needConsent: string;
  genericError: string;
  rateLimited: string;
  closed: string;
  notScheduled: string;
  startAgain: string;
  you: string;
  emergency: string;
  switchLanguage: string;
}> = {
  en: {
    brand: 'Heather',
    askName: "Hi, I'm Heather from MedComm 👋 What's your first name?",
    askPhone: (name) => `Nice to meet you, ${name}. What's the best mobile number to reach you?`,
    namePlaceholder: 'Your first name',
    phonePlaceholder: '(555) 555-5555',
    next: 'Next',
    join: 'Join',
    joining: 'Joining…',
    consent:
      'I agree MedComm and my care team may call and text this number about my care, including automated messages. Msg & data rates may apply. Reply STOP to opt out.',
    invalidName: 'Please enter just your first name.',
    invalidPhone: 'Please enter a 10-digit US mobile number.',
    needConsent: 'Please check the box so we can reach you.',
    genericError: 'Something went wrong. Please try again.',
    rateLimited: 'Too many tries. Please wait a bit and try again.',
    closed: "Sign-up isn't open yet. Please ask your nurse for help.",
    notScheduled:
      "We couldn't set that up. Please check your name and number are correct, or scan the QR code again.",
    startAgain: 'Start again',
    you: 'You',
    emergency: 'In an emergency, always call 911.',
    switchLanguage: 'Español',
  },
  es: {
    brand: 'Heather',
    askName: 'Hola, soy Heather de MedComm 👋 ¿Cuál es tu nombre?',
    askPhone: (name) => `Mucho gusto, ${name}. ¿Cuál es el mejor número de celular para comunicarnos contigo?`,
    namePlaceholder: 'Tu nombre',
    phonePlaceholder: '(555) 555-5555',
    next: 'Siguiente',
    join: 'Unirme',
    joining: 'Enviando…',
    consent:
      'Acepto que MedComm y mi equipo de cuidado me llamen y envíen mensajes de texto a este número sobre mi cuidado, incluidos mensajes automatizados. Pueden aplicarse tarifas de mensajes y datos. Responde STOP para cancelar.',
    invalidName: 'Por favor escribe solo tu nombre.',
    invalidPhone: 'Por favor escribe un número de celular de EE. UU. de 10 dígitos.',
    needConsent: 'Por favor marca la casilla para que podamos comunicarnos contigo.',
    genericError: 'Algo salió mal. Por favor inténtalo de nuevo.',
    rateLimited: 'Demasiados intentos. Espera un momento e inténtalo de nuevo.',
    closed: 'El registro aún no está abierto. Pide ayuda a tu enfermera.',
    notScheduled:
      'No pudimos completarlo. Revisa que tu nombre y número sean correctos, o escanea el código QR otra vez.',
    startAgain: 'Empezar de nuevo',
    you: 'Tú',
    emergency: 'En una emergencia, llama siempre al 911.',
    switchLanguage: 'English',
  },
};

/** Map a failed POST /api/join to the line the page shows. */
export function joinErrorMessage(status: number, language: JoinLanguage, serverError?: string): string {
  const copy = JOIN_COPY[language];
  if (status === 429) return copy.rateLimited;
  if (status === 503) return copy.closed;
  if (status === 400 && serverError && language === 'en') return serverError;
  return copy.genericError;
}
