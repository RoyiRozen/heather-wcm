/**
 * Marketing-route metadata, shared by the LandingPage client meta effect and
 * the build-time prerenderer (scripts/prerender.mjs). Each entry becomes a
 * real, statically prerendered URL with its own title/description/canonical:
 * the doc's "indexable depth" requirement (/evidence, /safety). /roi has no
 * section anymore; App.tsx still serves it the landing page with root meta.
 *
 * The category we claim by name is "after-ER follow-up". Keep these in step
 * with index.html, public/llms.txt and docs/website/LANDING_COPY_2026-11.md.
 */
export type LandingRouteMeta = {
  path: string;
  /** Section the route deep-links (scrolls) to; omit for the root. */
  sectionId?: string;
  title: string;
  description: string;
  /** Path used for the canonical URL ('/landing' canonicalizes to '/'). */
  canonicalPath: string;
  /** Include in sitemap.xml (duplicates like /landing are excluded). */
  sitemap: boolean;
};

const ROOT_TITLE = 'After-ER Follow-up | Heather by MedComm';
const ROOT_DESCRIPTION =
  'After-ER follow-up for health systems. Heather, MedComm’s AI clinical orchestrator, reinforces the discharge plan, books the in-network visit and flags concerns early.';

/** Open Graph and Twitter card copy (the same on every marketing route). */
export const LANDING_SOCIAL = {
  title: 'After-ER follow-up. Care breaks after the ER. We make sure it doesn’t.',
  description: 'Heather, MedComm’s AI clinical orchestrator, follows every patient after they leave your ER.',
  imageAlt: 'MedComm',
};

export const LANDING_ROUTE_META: LandingRouteMeta[] = [
  {
    path: '/',
    title: ROOT_TITLE,
    description: ROOT_DESCRIPTION,
    canonicalPath: '/',
    sitemap: true,
  },
  {
    path: '/landing',
    title: ROOT_TITLE,
    description: ROOT_DESCRIPTION,
    canonicalPath: '/',
    sitemap: false,
  },
  {
    path: '/evidence',
    sectionId: 'evidence',
    title: 'Early Evidence for After-ER Follow-up | MedComm',
    description:
      'Early study at a New York academic medical center: 12 patients and 12 clinicians. Being submitted for publication.',
    canonicalPath: '/evidence',
    sitemap: true,
  },
  {
    path: '/safety',
    sectionId: 'faq',
    title: 'Questions and Care Boundaries | MedComm',
    description:
      'Heather does not diagnose, prescribe, or change treatment. She follows escalation rules your clinicians approve. In an emergency, call 911.',
    canonicalPath: '/safety',
    sitemap: true,
  },
];
