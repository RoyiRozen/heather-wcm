import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import { Toaster as Sonner } from 'sonner';

// Tinted icon chip per toast type, in the brand status colours (Stable sage,
// High Coral-deep, Watch sand, Sky-deep info).
function IconChip({ className, children }: { className: string; children: ReactNode }) {
  return (
    <span className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] ${className}`} aria-hidden="true">
      {children}
    </span>
  );
}

export function Toaster() {
  return (
    <Sonner
      position="bottom-center"
      // `cc-portal` so the brand tokens resolve even when mounted outside `.cc-root`.
      className="cc-portal"
      icons={{
        success: <IconChip className="bg-[var(--cc-green-bg)] text-[#3f725d]"><CheckCircle2 size={18} /></IconChip>,
        error: <IconChip className="bg-[var(--cc-red-bg)] text-[#b04431]"><XCircle size={18} /></IconChip>,
        warning: <IconChip className="bg-[var(--cc-amber-bg)] text-[#946237]"><AlertTriangle size={18} /></IconChip>,
        info: <IconChip className="bg-[var(--cc-sky-bg)] text-[var(--cc-sky-deeper)]"><Info size={18} /></IconChip>,
      }}
      toastOptions={{
        classNames: {
          icon: '!m-0 !h-8 !w-8',
          title: '!font-semibold',
          description: '!text-[13px]',
        },
        style: {
          background: '#ffffff',
          color: 'var(--cc-ink, #111111)',
          border: '1px solid var(--cc-line, #e5e7eb)',
          borderRadius: '16px',
          boxShadow: 'var(--cc-shadow-lg, 0 4px 8px rgba(17, 24, 39, 0.04), 0 28px 56px -20px rgba(31, 43, 55, 0.28))',
          fontFamily: "var(--cc-body, 'Poppins', Arial, sans-serif)",
          fontSize: '14px',
          gap: '12px',
          padding: '12px 16px',
        },
      }}
    />
  );
}
