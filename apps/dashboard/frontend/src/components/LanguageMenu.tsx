/**
 * Language Menu Component
 * Dropdown for switching between English and Spanish
 */

import { useState, useRef, useEffect } from 'react';
import { LanguageIcon } from '@heroicons/react/24/outline';
import { useI18n } from '../lib/i18n';

export default function LanguageMenu() {
  const { language, setLanguage, t } = useI18n();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const options = [
    { value: 'en' as const, label: t('language.english') },
    { value: 'es' as const, label: t('language.spanish') },
  ];

  const selected = options.find(o => o.value === language) || options[0];

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (!containerRef.current) return;
      if (!containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  function handleSelect(value: 'en' | 'es') {
    setLanguage(value);
    setOpen(false);
  }

  return (
    <div ref={containerRef} className="relative inline-block">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="flex h-10 flex-shrink-0 items-center gap-2 rounded-full border border-white/20 bg-white/[0.08] px-3 text-white transition hover:bg-white/[0.16] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A7CFF2] sm:pl-3.5"
      >
        {/* Phones show the short code (EN / ES) so the pill never runs into
            the logo; the full name stays for screen readers. */}
        <span className="flex items-center gap-1.5 text-sm font-semibold sm:gap-2">
          <LanguageIcon className="h-4 w-4 flex-shrink-0 text-white/80" aria-hidden="true" />
          <span className="sm:hidden" aria-hidden="true">{selected.value.toUpperCase()}</span>
          <span className="sr-only sm:not-sr-only">{selected.label}</span>
        </span>
        <svg
          className={`hidden h-4 w-4 flex-shrink-0 text-white/70 transition-transform sm:block ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
        >
          <path
            d="M7 10l5 5 5-5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        <div
          className="absolute right-0 z-50 mt-2 w-44 overflow-hidden rounded-2xl border border-slate-200/80 bg-white p-1.5 shadow-[var(--shadow-lg)]"
          role="listbox"
          aria-activedescendant={`lang-${selected.value}`}
        >
          {options.map(opt => (
            <button
              key={opt.value}
              id={`lang-${opt.value}`}
              role="option"
              aria-selected={opt.value === selected.value}
              className={`flex h-10 w-full items-center justify-between rounded-xl px-3 text-left text-sm transition-colors ${
                opt.value === selected.value
                  ? 'bg-[#E6F1FB] font-semibold text-[#3F6589]'
                  : 'text-slate-700 hover:bg-slate-50'
              }`}
              onClick={() => handleSelect(opt.value)}
            >
              <span>{opt.label}</span>
              {opt.value === selected.value && (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  className="flex-shrink-0"
                  aria-hidden="true"
                >
                  <path
                    d="M14 4.66668L6.00004 12.6667L2.33337 9.00002L3.27337 8.06002L6.00004 10.78L13.06 3.72668L14 4.66668Z"
                    fill="currentColor"
                  />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
