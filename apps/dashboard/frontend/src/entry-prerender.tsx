/**
 * SSR entry for the build-time prerenderer (scripts/prerender.mjs).
 * Renders the landing page to static HTML so crawlers and AI agents see real
 * content instead of an empty <div id="root"> — the "critical" SEO fix from
 * the site audit. Not part of the browser bundle.
 */
import { renderToString } from 'react-dom/server';
import LandingPage from './pages/LandingPage';

export { LANDING_ROUTE_META } from './landing-route-meta';

export function render(): string {
  return renderToString(<LandingPage />);
}
