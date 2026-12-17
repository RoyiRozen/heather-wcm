/**
 * Profile Menu Component
 * User authentication menu with login/logout/switch account/admin dashboard options
 */

import { useState, useRef, useEffect } from 'react';
import { LogOut, Repeat, ShieldCheck, LogIn } from 'lucide-react';
import { useI18n } from '../lib/i18n';

type StoredUser = { id: string; email: string; name: string; role: string };

const ROLE_LABELS: Record<string, string> = {
  admin: 'Admin',
  case_manager: 'Care Manager',
  clinical_reviewer: 'Clinical Reviewer',
  reviewer: 'Reviewer',
  developer: 'Developer',
};

function roleLabel(role: string | undefined): string | null {
  if (!role) return null;
  return (
    ROLE_LABELS[role] ??
    role.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

function readStoredUser(): StoredUser | null {
  try {
    const stored = localStorage.getItem('user');
    return stored ? (JSON.parse(stored) as StoredUser) : null;
  } catch {
    return null;
  }
}

const ITEM_CLASS =
  'flex h-10 w-full items-center gap-2.5 rounded-xl px-3 text-left text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50';

export default function ProfileMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { t } = useI18n();

  // Read synchronously so the menu never flashes its signed-out state.
  const [user] = useState<StoredUser | null>(readStoredUser);

  const isAdmin = user?.role === 'admin';
  const role = roleLabel(user?.role);

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (!ref.current) return;
      if (!ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const handleSignOut = () => {
    localStorage.removeItem('authToken');
    localStorage.removeItem('user');
    setOpen(false);
    // Redirect to login page
    window.location.href = '/';
  };

  const handleSwitchAccount = () => {
    localStorage.removeItem('authToken');
    localStorage.removeItem('user');
    setOpen(false);
    // Redirect to login page
    window.location.href = '/';
  };

  return (
    <div className="relative" ref={ref}>
      <button
        className="flex h-10 w-10 items-center justify-center rounded-full border border-white/20 bg-white/[0.08] text-white transition hover:bg-white/[0.16] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A7CFF2]"
        onClick={() => setOpen(!open)}
        aria-label="Profile menu"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Profile"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="18"
          height="20"
          viewBox="0 0 18 20"
          fill="none"
          className="flex-shrink-0"
          aria-hidden="true"
        >
          <path
            d="M1 19V18C1 14.69 3.69 12 7 12H11C14.31 12 17 14.69 17 18V19"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M9 9C6.79 9 5 7.21 5 5C5 2.79 6.79 1 9 1C11.21 1 13 2.79 13 5C13 7.21 11.21 9 9 9Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-50 mt-2 w-64 overflow-hidden rounded-2xl border border-slate-200/80 bg-white text-sm shadow-[var(--shadow-lg)]"
        >
          {user ? (
            <>
              <div className="border-b border-slate-100 px-4 py-3.5">
                <div className="truncate text-[15px] font-semibold text-[#1f2b37]">{user.name}</div>
                <div className="truncate text-[13px] text-slate-600">{user.email}</div>
                {role && (
                  <span className="mt-2 inline-flex items-center rounded-full bg-[#EDEDF6] px-2.5 py-0.5 text-xs font-semibold text-[#55548A]">
                    {role}
                  </span>
                )}
              </div>
              <div className="p-1.5">
                {isAdmin && (
                  <button
                    role="menuitem"
                    className={ITEM_CLASS}
                    onClick={() => {
                      setOpen(false);
                      window.history.pushState({}, '', '/admin');
                      window.dispatchEvent(new PopStateEvent('popstate'));
                    }}
                  >
                    <ShieldCheck size={16} className="flex-shrink-0 text-[#6F6EA8]" aria-hidden="true" />
                    {t('profile.adminDashboard')}
                  </button>
                )}
                <button role="menuitem" className={ITEM_CLASS} onClick={handleSwitchAccount}>
                  <Repeat size={16} className="flex-shrink-0 text-slate-500" aria-hidden="true" />
                  {t('profile.switchAccount')}
                </button>
              </div>
              <div className="border-t border-slate-100 p-1.5">
                <button
                  role="menuitem"
                  className="flex h-10 w-full items-center gap-2.5 rounded-xl px-3 text-left text-sm font-semibold text-[#D2553F] transition-colors hover:bg-[#FBE7E0]"
                  onClick={handleSignOut}
                >
                  <LogOut size={16} className="flex-shrink-0" aria-hidden="true" />
                  {t('profile.signOut')}
                </button>
              </div>
            </>
          ) : (
            <div className="p-1.5">
              <button
                role="menuitem"
                className={ITEM_CLASS}
                onClick={() => {
                  setOpen(false);
                  window.location.href = '/';
                }}
              >
                <LogIn size={16} className="flex-shrink-0 text-slate-500" aria-hidden="true" />
                {t('profile.login')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
