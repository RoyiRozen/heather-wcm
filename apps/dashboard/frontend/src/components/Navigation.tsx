import { useState } from 'react';
import BrandLogo from './BrandLogo';

interface MenuItem {
  href: string;
  label: string;
}

export default function Navigation({
  brandName = "MedComm",
  menuItems = [],
  onGetStarted,
}: {
  brandName?: string;
  menuItems?: MenuItem[];
  onGetStarted?: () => void;
}) {
  const [isMenuOpen, setIsMenuOpen] = useState(false);

  const defaultMenuItems: MenuItem[] = [
    { href: "#what-we-do", label: "What We Do" },
    { href: "#how-it-works", label: "How It Works" },
    { href: "#results", label: "Results" },
  ];

  const items = menuItems.length > 0 ? menuItems : defaultMenuItems;

  const handleGetStarted = () => {
    if (onGetStarted) {
      onGetStarted();
    } else {
      const element = document.getElementById('demo');
      if (element) element.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const handleMenuClick = (href: string) => {
    if (href.startsWith('#')) {
      const element = document.querySelector(href);
      if (element) {
        element.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      }
    } else {
      window.history.pushState({}, '', href);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
    setIsMenuOpen(false);
  };

  return (
    <nav className="sticky top-0 z-50 w-full px-3 py-4">
      <div className="mx-auto max-w-[1104px]">
        <div className="relative flex h-[64px] items-center justify-between rounded-full border border-white/80 bg-white/92 px-4 shadow-[0_18px_42px_rgba(15,23,42,0.08)] backdrop-blur-xl md:h-[74px] md:px-6">

          <a
            href="/landing"
            className="flex items-center gap-2 rounded-2xl border border-[#2e3c4b] bg-[#1f2b37] px-4 py-2 shadow-[0_12px_28px_rgba(15,23,42,0.16)]"
            onClick={(e) => {
              e.preventDefault();
              handleMenuClick('/landing');
            }}
          >
            <BrandLogo alt={brandName} className="h-[30px] w-auto md:h-[38px]" />
          </a>

          <div className="hidden md:flex items-center gap-8">
            <a
              href="/landing"
              className="text-slate-600 hover:text-slate-950 transition-colors text-[14px] font-medium"
              onClick={(e) => {
                e.preventDefault();
                handleMenuClick('/landing');
              }}
            >
              Home
            </a>
            {items.map((item, index) => (
              <a
                key={index}
                href={item.href}
                className="text-slate-600 hover:text-slate-950 transition-colors text-[14px] font-medium"
                onClick={(e) => {
                  e.preventDefault();
                  handleMenuClick(item.href);
                }}
              >
                {item.label}
              </a>
            ))}
          </div>

          {/* ── Desktop right-side actions ── */}
          <div className="hidden md:flex items-center gap-5">
            <a
              href="/login"
              className="text-slate-500 hover:text-slate-950 transition-colors text-[14px] font-medium"
              onClick={(e) => {
                e.preventDefault();
                handleMenuClick('/login');
              }}
            >
              Login
            </a>
            <button
              onClick={handleGetStarted}
              className="px-5 py-2.5 rounded-full bg-[var(--brand-accent)] text-[#1A1922] font-semibold hover:shadow-lg hover:-translate-y-0.5 transition-all text-[14px]"
            >
              Request Demo
            </button>
          </div>

          {/* ── Mobile hamburger toggle ── */}
          <button
            className="md:hidden p-1.5 rounded-full hover:bg-slate-100 transition"
            onClick={() => setIsMenuOpen(!isMenuOpen)}
            aria-label="Toggle navigation menu"
          >
            <div className="w-5 h-4 flex flex-col justify-between">
              <span
                className={`block h-0.5 bg-slate-700 rounded-full transition-transform duration-300 origin-center ${
                  isMenuOpen ? 'rotate-45 translate-y-[7px]' : ''
                }`}
              />
              <span
                className={`block h-0.5 bg-slate-700 rounded-full transition-opacity duration-200 ${
                  isMenuOpen ? 'opacity-0' : ''
                }`}
              />
              <span
                className={`block h-0.5 bg-slate-700 rounded-full transition-transform duration-300 origin-center ${
                  isMenuOpen ? '-rotate-45 -translate-y-[7px]' : ''
                }`}
              />
            </div>
          </button>

          {/* ── Mobile dropdown menu ── */}
          {isMenuOpen && (
            <div className="md:hidden absolute left-0 right-0 top-[calc(100%+10px)]">
              <div className="rounded-2xl border border-slate-200 bg-white/95 shadow-[0_12px_40px_rgba(15,23,42,0.12)] backdrop-blur-md overflow-hidden">
                <div className="flex flex-col gap-2 p-4">
                  <a
                    href="/landing"
                    className="text-slate-700 hover:text-slate-950 transition-colors font-medium text-[13px]"
                    onClick={(e) => {
                      e.preventDefault();
                      handleMenuClick('/landing');
                    }}
                  >
                    Home
                  </a>
                  {items.map((item, index) => (
                    <a
                      key={index}
                      href={item.href}
                      className="text-slate-700 hover:text-slate-950 transition-colors font-medium text-left text-[13px]"
                      onClick={(e) => {
                        e.preventDefault();
                        handleMenuClick(item.href);
                      }}
                    >
                      {item.label}
                    </a>
                  ))}
                  <div className="h-px bg-gray-200 my-1.5" />
                  <a
                    href="/login"
                    className="text-slate-500 hover:text-slate-950 transition-colors font-medium text-[13px]"
                    onClick={(e) => {
                      e.preventDefault();
                      handleMenuClick('/login');
                    }}
                  >
                    Login
                  </a>
                  <button
                    onClick={handleGetStarted}
                    className="px-5 py-2.5 rounded-full bg-[var(--brand-accent)] text-[#1A1922] font-semibold transition-all w-fit shadow-sm text-[13px]"
                  >
                    Request Demo
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}
