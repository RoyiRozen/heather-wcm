import { useEffect, useState } from 'react';
import { C, FONT_SERIF, LOGO_SRC, WASH, navigateToLanding, navigateToLogin, scrollToId } from './theme';
import { BrandWavesTop, CtaButton, IconArrow } from './ui';
import PatientWeek from './PatientWeek';

const NAV_LINKS: Array<{ label: string; id: string }> = [
  { label: 'How it works', id: 'how-it-works' },
  { label: 'Outcomes', id: 'outcomes' },
  { label: 'Who we serve', id: 'who-we-serve' },
  { label: 'Evidence', id: 'evidence' },
];

/** The hero and nav use a slightly wider frame than the rest of the page. */
const WIDE = 'mx-auto w-full max-w-[1280px] px-5 md:px-8';

/**
 * The top bar. On landing, and for as long as it sits over the hero, it is solid dark
 * blue. Once the hero has scrolled past, it turns to glass and takes the color of the
 * section under it: light glass with dark text over light sections, dark blue glass
 * with white text over sections marked data-nav-theme="dark".
 */
export function Nav() {
  const [open, setOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const [solid, setSolid] = useState(true);

  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const probe = 44; // the vertical middle of the bar
      let overDark = false;
      document.querySelectorAll<HTMLElement>('[data-nav-theme="dark"]').forEach((element) => {
        const rect = element.getBoundingClientRect();
        if (rect.top <= probe && rect.bottom >= probe) overDark = true;
      });
      setDark(overDark);
      const hero = document.querySelector<HTMLElement>('[data-nav-solid]');
      setSolid(hero ? hero.getBoundingClientRect().bottom > probe : false);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  const go = (id: string) => {
    scrollToId(id);
    setOpen(false);
  };

  const onDark = solid || dark;
  const text = onDark ? 'rgba(255,255,255,.82)' : C.gray;
  const strong = onDark ? '#FFFFFF' : C.ink;
  const edge = onDark ? 'rgba(255,255,255,.16)' : 'rgba(17,17,17,.09)';

  return (
    <nav aria-label="Main" className="sticky top-0 z-50 px-3 pt-3 md:px-5">
      <div
        className="mx-auto w-full max-w-[1280px] rounded-[26px] border transition-colors duration-300"
        style={{
          background: solid ? C.navBg : dark ? `${C.navBg}8C` : 'rgba(255,255,255,.58)',
          borderColor: edge,
          backdropFilter: 'blur(18px) saturate(1.6)',
          WebkitBackdropFilter: 'blur(18px) saturate(1.6)',
          boxShadow: '0 8px 30px rgba(17,17,17,.06)',
        }}
      >
        <div className="flex h-[62px] items-center justify-between px-4 md:px-6">
          <a href="/landing" onClick={navigateToLanding} aria-label="MedComm home">
            <img src={LOGO_SRC} alt="MedComm" width={143} height={30} className="h-[30px] w-auto" />
          </a>
          <div className="hidden items-center gap-9 text-[14px] font-medium transition-colors duration-300 lg:flex" style={{ color: text }}>
            {NAV_LINKS.map((link) => (
              <button key={link.id} type="button" onClick={() => go(link.id)} className="whitespace-nowrap transition-opacity hover:opacity-70">
                {link.label}
              </button>
            ))}
          </div>
          <div className="hidden items-center gap-3 lg:flex">
            <CtaButton size="sm" />
            <a
              href="/login"
              onClick={navigateToLogin}
              className="whitespace-nowrap rounded-full border px-5 py-2.5 text-[13px] font-semibold transition-colors duration-300"
              style={{ borderColor: onDark ? 'rgba(255,255,255,.3)' : 'rgba(17,17,17,.18)', color: strong }}
            >
              Log in
            </a>
          </div>
          <div className="flex items-center gap-3 lg:hidden">
            <CtaButton size="sm" className="hidden sm:inline-flex" />
            <button type="button" className="p-2" onClick={() => setOpen(!open)} aria-label="Menu" aria-expanded={open}>
              <span className="flex w-5 flex-col gap-1">
                {[open ? 'translate-y-[6px] rotate-45' : '', open ? 'opacity-0' : '', open ? '-translate-y-[6px] -rotate-45' : ''].map((state, index) => (
                  <span key={index} className={`h-0.5 rounded transition-all ${state}`} style={{ background: strong }} />
                ))}
              </span>
            </button>
          </div>
        </div>
        {open && (
          <div className="flex flex-col gap-4 border-t px-5 pb-6 pt-4 text-[15px] font-medium lg:hidden" style={{ borderColor: edge, color: text }}>
            {NAV_LINKS.map((link) => (
              <button key={link.id} type="button" onClick={() => go(link.id)} className="text-left">
                {link.label}
              </button>
            ))}
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <CtaButton size="sm" className="sm:hidden" />
              <a
                href="/login"
                onClick={(event) => {
                  navigateToLogin(event);
                  setOpen(false);
                }}
                className="rounded-full border px-5 py-2.5 text-[13px] font-semibold"
                style={{ borderColor: onDark ? 'rgba(255,255,255,.3)' : 'rgba(17,17,17,.18)', color: strong }}
              >
                Log in
              </a>
            </div>
          </div>
        )}
      </div>
    </nav>
  );
}

const SUPPORTERS: Array<{ name: string; src: string; className: string }> = [
  { name: 'NSF I-Corps', src: '/nsf-icorps.png', className: 'h-10' },
  { name: 'Cornell Tech', src: '/landing-page/logos/cornell-tech-mono.png', className: 'h-10' },
  { name: 'C10 Labs', src: '/landing-page/c10labs-logo.png', className: 'h-[18px]' },
  { name: 'Creative Destruction Lab', src: '/landing-page/logos/creative-destruction-lab.png', className: 'h-9' },
  { name: 'Runway Startups at Cornell Tech', src: '/landing-page/logos/runway-cornell-tech.png', className: 'h-11' },
  { name: 'Lowenstein Sandler VentureCrush FG', src: '/landing-page/logos/venturecrush-fg.png', className: 'h-11' },
];

// Each half of the carousel repeats the row, so it is wider than any screen.
const HALF_REPEATS = 2;

function SupporterRow({ duplicate }: { duplicate: boolean }) {
  return (
    <>
      {Array.from({ length: HALF_REPEATS }, (_, repeat) =>
        SUPPORTERS.map((supporter) => {
          const extra = duplicate || repeat > 0;
          return (
            <li
              key={`${repeat}-${supporter.name}`}
              className={`flex h-12 flex-shrink-0 items-center px-7 md:px-11 ${extra ? 'landing-marquee-dup' : ''}`}
              aria-hidden={extra ? true : undefined}
            >
              <img
                src={supporter.src}
                alt={extra ? '' : supporter.name}
                loading="lazy"
                className={`w-auto object-contain opacity-75 grayscale ${supporter.className}`}
              />
            </li>
          );
        })
      )}
    </>
  );
}

/** Supporter logos as a slow carousel. It stops on hover and with reduced motion. */
function Supporters() {
  return (
    <div className="mt-14 md:mt-20">
      <p className="mb-5 text-center text-[11px] font-semibold uppercase tracking-[0.16em]" style={{ color: C.gray }}>
        Built with clinicians. Supported by
      </p>
      <div className="landing-marquee overflow-hidden">
        <ul className="landing-marquee-track flex items-center">
          <SupporterRow duplicate={false} />
          <SupporterRow duplicate />
        </ul>
      </div>
    </div>
  );
}

export function Hero() {
  return (
    <section data-nav-solid className="relative -mt-[78px] overflow-hidden pb-10 pt-[126px] md:pb-12 md:pt-[158px]" style={{ background: WASH }}>
      <BrandWavesTop />
      <div className={`${WIDE} relative`}>
        <div className="grid items-center gap-12 lg:grid-cols-[1fr_1fr] lg:gap-8 xl:grid-cols-[1.05fr_.95fr] xl:gap-12">
          <div className="landing-hero-copy min-w-0">
            <h1
              className="mb-6 text-[36px] font-medium leading-[1.1] tracking-[-0.03em] sm:text-[44px] lg:text-[40px] xl:text-[50px]"
              style={{ color: C.ink }}
            >
              <span className="lg:block lg:whitespace-nowrap">Care breaks after the ER. </span>
              <span className="lg:block lg:whitespace-nowrap" style={{ color: C.coralDeep }}>
                We make sure it doesn&rsquo;t.
              </span>
            </h1>
            <p className="mb-9 max-w-[540px] text-[19px] leading-[1.5] md:text-[21px]" style={{ color: C.gray, fontFamily: FONT_SERIF }}>
              Heather, our AI clinical orchestrator, follows every patient after they leave your ER. She reinforces the
              discharge plan, books the follow-up in your network, and flags concerns to your team early.
            </p>
            <div className="flex flex-col items-stretch gap-4 sm:flex-row sm:items-center sm:gap-6">
              <CtaButton className="landing-paper-shadow" />
              <button
                type="button"
                onClick={() => scrollToId('how-it-works')}
                className="group inline-flex items-center justify-center gap-1.5 text-[15px] font-semibold transition-opacity hover:opacity-70"
                style={{ color: C.ink }}
              >
                See how it works
                <IconArrow className="rotate-90 transition-transform group-hover:translate-y-0.5" />
              </button>
            </div>
          </div>

          {/* photo with two small boxes: what Heather is doing now, and what got done */}
          <div className="landing-hero-visual relative mx-auto w-full min-w-0 max-w-[600px] pb-[112px] pt-[124px] sm:pb-[96px] sm:pl-[29%] sm:pr-[11%] sm:pt-11 lg:ml-auto lg:mr-0">
            {/* The photo the earlier page used: "Elderly man with glasses making a phone call indoors",
                SHVETS production, Pexels (free to use, no attribution required: pexels.com/license,
                https://www.pexels.com/photo/elderly-man-on-a-call-8899563/). Served from the repo. */}
            <img
              src="/landing-page/hero-patient-home-1080.webp"
              srcSet="/landing-page/hero-patient-home-640.webp 640w, /landing-page/hero-patient-home-1080.webp 1080w"
              sizes="(min-width: 640px) 380px, 100vw"
              width={1080}
              height={1080}
              alt="A patient at home talking on the phone"
              fetchPriority="high"
              className="aspect-[20/21] w-full rounded-[28px] object-cover landing-paper-shadow-lg"
            />
            <PatientWeek variant="short" />
          </div>
        </div>
      </div>
      <Supporters />
    </section>
  );
}
