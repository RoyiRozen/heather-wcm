import { useEffect } from 'react';
import { LANDING_ROUTE_META, LANDING_SOCIAL } from '../landing-route-meta';
import { Hero, Nav } from '../components/landing/Top';
import { PatientProblem, SeeIt, Solution, SystemProblem } from '../components/landing/Story';
import { Audiences, Learned, Outcomes } from '../components/landing/Value';
import { Contact, Faq, Footer, MobileCta } from '../components/landing/Closing';
import { PAGE_PATTERN } from '../components/landing/theme';

/**
 * The MedComm landing page: after-ER follow-up.
 *
 * Copy deck: docs/website/LANDING_COPY_2026-11.md. Sections live in
 * components/landing. The page is prerendered at build time
 * (scripts/prerender.mjs) for /, /landing, /evidence and /safety.
 */

function upsertMetaName(name: string, content: string) {
  const existing = document.querySelector(`meta[name="${name}"]`) as HTMLMetaElement | null;
  if (existing) {
    existing.content = content;
    return;
  }

  const meta = document.createElement('meta');
  meta.name = name;
  meta.content = content;
  document.head.appendChild(meta);
}

function upsertMetaProperty(property: string, content: string) {
  const existing = document.querySelector(`meta[property="${property}"]`) as HTMLMetaElement | null;
  if (existing) {
    existing.content = content;
    return;
  }

  const meta = document.createElement('meta');
  meta.setAttribute('property', property);
  meta.content = content;
  document.head.appendChild(meta);
}

function upsertCanonical(href: string) {
  const existing = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
  if (existing) {
    existing.href = href;
    return;
  }

  const link = document.createElement('link');
  link.rel = 'canonical';
  link.href = href;
  document.head.appendChild(link);
}

export default function LandingPage() {
  useEffect(() => {
    const origin = window.location.origin;

    const path = window.location.pathname.replace(/\/+$/, '') || '/';
    const routeMeta = LANDING_ROUTE_META.find((m) => m.path === path) ?? LANDING_ROUTE_META[0];

    document.title = routeMeta.title;
    upsertMetaName('description', routeMeta.description);
    upsertCanonical(`${origin}${routeMeta.canonicalPath}`);
    upsertMetaProperty('og:title', LANDING_SOCIAL.title);
    upsertMetaProperty('og:description', LANDING_SOCIAL.description);
    const ogImage = `${origin}/landing-page/og-image.png`;
    upsertMetaProperty('og:type', 'website');
    upsertMetaProperty('og:site_name', 'MedComm');
    upsertMetaProperty('og:image', ogImage);
    upsertMetaProperty('og:image:type', 'image/png');
    upsertMetaProperty('og:image:width', '1200');
    upsertMetaProperty('og:image:height', '630');
    upsertMetaProperty('og:image:alt', LANDING_SOCIAL.imageAlt);
    upsertMetaProperty('og:url', `${origin}${routeMeta.canonicalPath}`);
    upsertMetaName('twitter:card', 'summary_large_image');
    upsertMetaName('twitter:title', LANDING_SOCIAL.title);
    upsertMetaName('twitter:description', LANDING_SOCIAL.description);
    upsertMetaName('twitter:image', ogImage);
    upsertMetaName('twitter:image:alt', LANDING_SOCIAL.imageAlt);
  }, []);

  // Marketing routes (/evidence, /safety) render this
  // same page and deep-link to their section.
  useEffect(() => {
    const path = window.location.pathname.replace(/\/+$/, '') || '/';
    const routeMeta = LANDING_ROUTE_META.find((m) => m.path === path);
    const sectionId = routeMeta?.sectionId;
    if (!sectionId) return;
    const timer = window.setTimeout(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth' });
    }, 300);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="relative min-h-screen bg-white" style={{ fontFamily: 'Poppins, Arial, sans-serif', color: '#111111' }}>
      {/* one fine gray pattern behind the whole page */}
      <div className="pointer-events-none fixed inset-0 z-0" aria-hidden="true" style={PAGE_PATTERN} />
      <Nav />
      <main className="relative z-[1] overflow-x-clip">
        <Hero />
        <PatientProblem />
        <SystemProblem />
        <Solution />
        <SeeIt />
        <Outcomes />
        <Audiences />
        <Learned />
        <Faq />
        <Contact />
      </main>
      <div className="relative z-[1]">
        <Footer />
      </div>
      <MobileCta />
    </div>
  );
}
