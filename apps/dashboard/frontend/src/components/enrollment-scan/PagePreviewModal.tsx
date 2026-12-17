/**
 * Enrollment scan: the page viewer (PLAN section 3.16).
 *
 * Portaled to document.body on a dark backdrop: the page photo (or a note that
 * it is gone after a reload), "Page N of M", Previous and Next (buttons, the
 * arrow keys and a horizontal swipe), the page's chip, Retake this page and
 * Close. Escape closes; Tab stays inside the dialog.
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, TouchEvent } from 'react';
import { createPortal } from 'react-dom';
import { Camera, ChevronLeft, ChevronRight, FileText, X } from 'lucide-react';
import { ENROLLMENT_SCAN_COPY as COPY } from '../../lib/enrollment-scan/copy';
import { CHIP_TONE_STYLE, trayChip } from '../../lib/enrollment-scan/scan-model';
import type { PagePreviewModalProps } from '../../lib/enrollment-scan/types';

const FONT = "'Poppins', Arial, sans-serif";
const Z_INDEX = 1150;
const SWIPE_MIN_PX = 50;

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Keeps Tab and Shift+Tab inside `root` (a simple focus trap for an aria-modal dialog). */
function trapTab(event: KeyboardEvent, root: HTMLElement | null): void {
  if (event.key !== 'Tab' || !root) return;
  const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (items.length === 0) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  const inside = active instanceof Node && root.contains(active);
  if (event.shiftKey) {
    if (!inside || active === first) {
      event.preventDefault();
      last.focus();
    }
  } else if (!inside || active === last) {
    event.preventDefault();
    first.focus();
  }
}

const navButton: CSSProperties = {
  minWidth: 44,
  minHeight: 44,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  borderRadius: 999,
  border: '1px solid rgba(255,255,255,0.28)',
  background: 'rgba(255,255,255,0.08)',
  color: '#FFFFFF',
  fontFamily: FONT,
  fontSize: 14,
  fontWeight: 500,
  padding: '0 14px',
  cursor: 'pointer',
};

export default function PagePreviewModal({ open, pages, startLocalId, onClose, onRetake }: PagePreviewModalProps) {
  const [currentId, setCurrentId] = useState<string | null>(startLocalId);
  const [openedFor, setOpenedFor] = useState<{ open: boolean; start: string | null }>({ open, start: startLocalId });
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const touchStartX = useRef<number | null>(null);

  // A new open (or a new start page) jumps to the start page.
  if (openedFor.open !== open || openedFor.start !== startLocalId) {
    setOpenedFor({ open, start: startLocalId });
    if (open) setCurrentId(startLocalId);
  }

  const found = pages.findIndex((p) => p.localId === currentId);
  const index = pages.length === 0 ? -1 : found >= 0 ? found : 0;
  const page = index >= 0 ? pages[index] : null;
  const total = pages.length;

  const go = (delta: number) => {
    if (total === 0) return;
    const next = Math.min(Math.max(index + delta, 0), total - 1);
    setCurrentId(pages[next].localId);
  };
  const goRef = useRef(go);
  goRef.current = go;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Keyboard: Escape closes, arrows move. Focus goes to Close on open and back on close.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goRef.current(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goRef.current(1);
      } else {
        trapTab(event, dialogRef.current);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [open]);

  if (!open || !page || typeof document === 'undefined') return null;

  const chip = trayChip(page);
  const tone = CHIP_TONE_STYLE[chip.tone];

  const onTouchStart = (event: TouchEvent) => {
    touchStartX.current = event.touches[0]?.clientX ?? null;
  };
  const onTouchEnd = (event: TouchEvent) => {
    const start = touchStartX.current;
    touchStartX.current = null;
    const end = event.changedTouches[0]?.clientX;
    if (start === null || end === undefined) return;
    const dx = end - start;
    if (Math.abs(dx) < SWIPE_MIN_PX) return;
    go(dx < 0 ? 1 : -1);
  };

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={COPY.preview.title(page.number, total)}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        height: '100dvh',
        zIndex: Z_INDEX,
        background: 'rgba(11,15,20,0.92)',
        color: '#FFFFFF',
        fontFamily: FONT,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: 'max(12px, env(safe-area-inset-top)) 16px 8px',
        }}
      >
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 16, fontWeight: 600 }}>{COPY.preview.title(page.number, total)}</span>
          <span
            style={{
              borderRadius: 999,
              padding: '2px 10px',
              fontSize: 12,
              fontWeight: 500,
              background: tone.background,
              color: tone.color,
            }}
          >
            {chip.text}
          </span>
        </div>
        <button ref={closeRef} type="button" onClick={onClose} style={navButton}>
          <X size={18} aria-hidden="true" />
          {COPY.preview.close}
        </button>
      </div>

      <div
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '8px 16px' }}
      >
        {page.fullUrl ? (
          <img
            src={page.fullUrl}
            alt={COPY.tray.pageLabel(page.number)}
            style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 8, background: '#FFFFFF' }}
          />
        ) : (
          <div style={{ maxWidth: 320, textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
            <FileText size={40} aria-hidden="true" />
            <p style={{ margin: 0, fontSize: 15, lineHeight: 1.5 }}>{COPY.preview.noPhoto}</p>
          </div>
        )}
      </div>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          padding: '8px 16px max(16px, env(safe-area-inset-bottom))',
        }}
      >
        <button
          type="button"
          onClick={() => go(-1)}
          disabled={index <= 0}
          aria-label={COPY.preview.previous}
          style={{ ...navButton, opacity: index <= 0 ? 0.4 : 1 }}
        >
          <ChevronLeft size={20} aria-hidden="true" />
        </button>
        {onRetake && (
          <button
            type="button"
            onClick={() => onRetake(page.localId)}
            style={{ ...navButton, background: '#FFFFFF', color: '#111111', border: 'none', fontWeight: 600 }}
          >
            <Camera size={18} aria-hidden="true" />
            {COPY.preview.retake}
          </button>
        )}
        <button
          type="button"
          onClick={() => go(1)}
          disabled={index >= total - 1}
          aria-label={COPY.preview.next}
          style={{ ...navButton, opacity: index >= total - 1 ? 0.4 : 1 }}
        >
          <ChevronRight size={20} aria-hidden="true" />
        </button>
      </div>
    </div>,
    document.body
  );
}
