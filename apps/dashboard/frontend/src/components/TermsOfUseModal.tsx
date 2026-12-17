import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { TERMS_OF_USE, TERMS_OF_USE_TITLE } from '../lib/terms';

interface TermsOfUseModalProps {
  onClose: () => void;
}

// MedComm modal system (shared with the patient dialogs): slate backdrop + blur,
// 20px panel, title + X header, scrolling body, right-aligned footer. Portaled
// with `cc-portal` so the brand tokens resolve on the login / chat pages too.
export default function TermsOfUseModal({ onClose }: TermsOfUseModalProps) {
  return createPortal(
    <div
      className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="terms-of-use-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-[20px] bg-white shadow-[var(--cc-shadow-lg)]">
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cc-line)] px-6 py-4">
          <h2 id="terms-of-use-title" className="text-lg font-semibold leading-snug text-[var(--cc-slate)]">{TERMS_OF_USE_TITLE}</h2>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--cc-ink-soft)] transition-colors hover:bg-gray-100 hover:text-[var(--cc-slate)]"
            aria-label="Close terms of use"
          >
            <X size={18} />
          </button>
        </div>
        <div className="cc-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-[var(--cc-ink-soft)]">
            {TERMS_OF_USE}
          </pre>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--cc-line)] px-6 py-4">
          <button type="button" onClick={onClose} className="cc-btn cc-btn--primary min-h-[40px]">
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
