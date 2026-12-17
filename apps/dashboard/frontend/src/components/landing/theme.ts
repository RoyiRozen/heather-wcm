import type { MouseEvent } from 'react';

/** Official MedComm brand palette (see the brand rules in the root CLAUDE.md). */
export const C = {
  coral: '#F27F68', // primary accent (logo color)
  coralDeep: '#D2553F', // deepened coral for colored text on light backgrounds
  coralBg: '#FBE7E0',
  sky: '#A7CFF2',
  skyWash: '#AFCFF1',
  skyDeep: '#4E7BA6', // deepened sky for legible text and labels
  skyBg: '#EAF6FF',
  peach: '#FDB6AA',
  lavender: '#BBBAD9',
  sand: '#B57A43',
  sandBg: '#F8EADB',
  sage: '#4E8C73',
  sageBg: '#E5F0EA',
  ink: '#111111',
  navBg: '#1f2b37', // the dark blue top bar (the slate the dashboard's top bar uses)
  gray: '#4b5563',
  grayFaint: '#6b7280',
  line: 'rgba(17,17,17,.08)',
  paper: '#FFFFFF',
  field: '#F7F7F8',
} as const;

/** The signature backdrop: a soft white to Sky to Peach wash. */
export const WASH = `linear-gradient(160deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0) 30%, ${C.skyWash}50 64%, ${C.peach}60 100%)`;
export const WASH_SOFT = `linear-gradient(180deg, rgba(255,255,255,0) 0%, ${C.skyWash}30 55%, ${C.peach}38 100%)`;

/** Soft tinted section background (translucent, so the page pattern shows through). */
export const TINT = 'rgba(232,242,252,.38)';

/** The small dotted texture the earlier page used, fixed behind the whole page. */
export const PAGE_PATTERN = {
  backgroundImage: 'radial-gradient(rgba(78,123,166,0.13) 1.2px, transparent 1.3px)',
  backgroundSize: '26px 26px',
} as const;

/** The deck's type: IBM Plex Mono for titles, Source Serif for statements and numbers, Poppins for the rest. */
export const FONT_MONO = "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace";
export const FONT_SERIF = "'Source Serif 4', 'Source Serif Pro', Georgia, 'Times New Roman', serif";

export const LOGO_SRC = '/brand/medcomm-horizontal.svg';

export function navigate(to: string) {
  if (window.location.pathname !== to) {
    window.history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }
}

export function navigateToLanding(event: MouseEvent<HTMLAnchorElement>) {
  event.preventDefault();
  navigate('/landing');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function navigateToLogin(event: MouseEvent<HTMLAnchorElement>) {
  event.preventDefault();
  navigate('/login');
}

export function scrollToId(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
}
