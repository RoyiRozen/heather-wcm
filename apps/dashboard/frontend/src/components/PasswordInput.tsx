import { useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';

/**
 * Password field with a show/hide eye toggle (Block 14, 2026-08-18).
 *
 * One component for every password box — sign-up AND login — so the behaviour
 * is identical everywhere and a future change happens once. The toggle is a
 * real button (keyboard reachable, aria-pressed, aria-label) and never a
 * clickable icon-only span. Styling is passed through `className` so the field
 * matches whichever page it lives on rather than dragging its own look around.
 */
export default function PasswordInput({
  className,
  wrapperClassName,
  ...inputProps
}: InputHTMLAttributes<HTMLInputElement> & { wrapperClassName?: string }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className={`relative ${wrapperClassName ?? ''}`}>
      <input
        {...inputProps}
        type={visible ? 'text' : 'password'}
        className={`${className ?? ''} pr-11`}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
        tabIndex={0}
        className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-slate-500 transition hover:text-slate-700 focus:outline-none focus-visible:text-[#4E7BA6]"
      >
        {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
      </button>
    </div>
  );
}
