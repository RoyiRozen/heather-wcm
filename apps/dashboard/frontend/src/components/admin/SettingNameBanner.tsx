/**
 * Admin console → settings the server is ignoring because their NAME is wrong
 * (a pasted space, a typo in a FEATURE_ name). Shows nothing when every name is
 * fine. The text comes from the server (lib/setting-name-check.ts).
 * API: GET /api/admin/setting-check (admin only; names, never values).
 * Brand: Watch, sand #B57A43 on #F8EADB, Poppins. It is a warning, not an alarm.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { apiFetch } from '../../api';

interface SettingCheck {
  ok: boolean;
  banner: string | null;
  problems: Array<{ name: string; problem: string; looksLike: string | null; message: string }>;
}

export default function SettingNameBanner() {
  const [check, setCheck] = useState<SettingCheck | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiFetch<SettingCheck>('/api/admin/setting-check')
      .then((result) => {
        if (!cancelled) setCheck(result);
      })
      .catch(() => {
        // A failed check shows nothing: this banner is advice, never a blocker.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!check || check.ok || !check.banner) return null;

  return (
    <section
      className="mb-6 rounded-2xl px-5 py-4"
      style={{ background: '#F8EADB', border: '1px solid #B57A43', color: '#8A5A2B', fontFamily: 'var(--cc-display)' }}
      role="status"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
          style={{ background: '#B57A43', color: '#fff' }}
        >
          <AlertTriangle size={18} />
        </span>
        <div className="min-w-0">
          <p className="text-[16px] font-bold leading-snug">{check.banner}</p>
          <ul className="mt-2 space-y-1 text-[13px] font-medium">
            {check.problems.map((problem) => (
              <li key={problem.name} className="break-words">
                {problem.message}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[13px]">Fix the name where the server&apos;s settings are kept (Railway), then redeploy.</p>
        </div>
      </div>
    </section>
  );
}
