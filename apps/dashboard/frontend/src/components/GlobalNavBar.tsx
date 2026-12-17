/**
 * Global Navigation Bar Component
 * Consistent navigation across all pages: Escalations, Patients, Calendar, Analytics
 */

import { useI18n } from '../lib/i18n';
import BrandLogo from './BrandLogo';
import OrgBrandBadge from './OrgBrandBadge';

interface GlobalNavBarProps {
  showUploadButton?: boolean;
  onUploadClick?: () => void;
  activePage?: 'escalations' | 'patients' | 'calendar' | 'labs' | 'playground';
}

export default function GlobalNavBar({ showUploadButton = false, onUploadClick, activePage }: GlobalNavBarProps) {
  const { t } = useI18n();
  // Determine active page from current URL if not provided
  const getCurrentPage = () => {
    if (activePage) return activePage;
    const path = window.location.pathname;
    if (path.includes('/patients')) return 'patients';
    if (path.includes('/calendar')) return 'calendar';
    if (path.includes('/labs')) return 'labs';
    if (path.includes('/playground')) return 'playground';
    return 'escalations';
  };

  const currentPage = getCurrentPage();

  const isActive = (page: string) => currentPage === page;

  return (
    <div className="bg-white border-b border-[var(--border)]">
      <div className="max-w-7xl mx-auto px-6 py-3 flex items-center gap-4">
        {/* Logo */}
        <a href="/" className="flex-shrink-0 rounded-2xl border border-[#2e3c4b] bg-[#1f2b37] px-4 py-2 shadow-[0_10px_24px_rgba(15,23,42,0.14)]">
          <BrandLogo className="h-[35px] w-auto flex-shrink-0" />
        </a>

        {/* Org branding (doc 12): "MedComm for <org>" */}
        <OrgBrandBadge />

        {/* Separator */}
        <div className="h-6 w-px bg-gray-300"></div>

        {/* Navigation */}
        <button
          onClick={() => {
            window.history.pushState({}, '', '/');
            // Force update for non-popstate routers
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
          className={`font-medium pb-1 transition-colors ${isActive('escalations')
              ? 'text-[var(--fg)] border-b-2 border-[var(--brand-primary)]'
              : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
        >
          {t('nav.escalations')}
        </button>
        <button
          onClick={() => {
            window.history.pushState({}, '', '/patients');
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
          className={`font-medium pb-1 transition-colors ${isActive('patients')
              ? 'text-[var(--fg)] border-b-2 border-[var(--brand-primary)]'
              : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
        >
          {t('nav.patients')}
        </button>
        <button
          onClick={() => {
            window.history.pushState({}, '', '/labs');
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
          className={`font-medium pb-1 transition-colors ${isActive('labs')
              ? 'text-[var(--fg)] border-b-2 border-[var(--brand-primary)]'
              : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
        >
          {t('nav.labs')}
        </button>
        <button
          onClick={() => {
            window.history.pushState({}, '', '/calendar');
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
          className={`font-medium pb-1 transition-colors ${isActive('calendar')
              ? 'text-[var(--fg)] border-b-2 border-[var(--brand-primary)]'
              : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
        >
          {t('nav.calendar')}
        </button>
        <button
          onClick={() => {
            window.history.pushState({}, '', '/playground');
            window.dispatchEvent(new PopStateEvent('popstate'));
          }}
          className={`font-medium pb-1 transition-colors ${isActive('playground')
              ? 'text-[var(--fg)] border-b-2 border-[var(--brand-primary)]'
              : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
        >
          {t('nav.playground')}
        </button>

        {showUploadButton && (
          <button
            onClick={onUploadClick}
            className="ml-auto btn-primary px-4 py-2 rounded-lg font-medium"
          >
            {t('nav.uploadCase')}
          </button>
        )}
      </div>
    </div>
  );
}
