/**
 * Org brand badge (doc 12 PR-D): renders the active organization's logo +
 * name beside the MedComm mark — "MedComm for Weill Cornell Medicine".
 * Returns null when org branding is off or no org applies, so it is safe to
 * drop into any header unconditionally.
 */

import { getActiveOrgBranding } from '../lib/org-branding';

export default function OrgBrandBadge({
  className = '',
  tone = 'light',
}: {
  className?: string;
  /** 'dark' for dark headers (TopBar): light text + a white chip behind the logo. */
  tone?: 'light' | 'dark';
}) {
  const org = getActiveOrgBranding();
  if (!org) return null;

  const forClass =
    tone === 'dark' ? 'text-white/60' : 'text-[var(--fg-muted)]';
  const nameClass =
    tone === 'dark' ? 'text-white/90' : 'text-[var(--fg)]';

  return (
    <div className={`flex items-center gap-2 min-w-0 ${className}`} title={org.brandName}>
      <span className={`text-xs font-medium flex-shrink-0 ${forClass}`}>for</span>
      {org.logoUrl ? (
        <span
          className={`flex-shrink-0 rounded-md px-2 py-1 ${tone === 'dark' ? 'bg-white/95' : ''}`}
        >
          <img
            src={org.logoUrl}
            alt={org.brandName}
            className="h-6 w-auto max-w-[160px] object-contain"
          />
        </span>
      ) : (
        <span className={`truncate text-sm font-semibold ${nameClass}`}>{org.brandName}</span>
      )}
    </div>
  );
}
