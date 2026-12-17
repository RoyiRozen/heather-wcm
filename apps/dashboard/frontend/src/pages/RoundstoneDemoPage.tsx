/**
 * Roundstone demo: the pre-cert trigger walkthrough built for Michael Schroeder (Roundstone).
 *
 * The demo is its own small app (team-63/roundstone-precert). Its web build runs entirely in
 * the browser, so there is no server behind it: `npm run build:web` in that folder writes it to
 * public/demos/roundstone/, and this page shows it in a frame. Admins only. Simulated data only.
 * Route: /admin/roundstone-demo.
 */
import { ExternalLink } from 'lucide-react';

const DEMO_URL = '/demos/roundstone/index.html';

export default function RoundstoneDemoPage() {
  return (
    <div className="mx-auto flex max-w-[1480px] flex-col px-6 pt-6 pb-4 lg:px-8" style={{ height: 'calc((100vh - 113px) / 0.8)' }}>
      <div className="mb-3 flex items-end justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-semibold leading-tight text-[var(--cc-ink,#111)]">Roundstone demo</h1>
          <p className="text-[15px] text-[var(--cc-mid-gray,#4b5563)]">
            The pre-cert approval as the trigger for site-of-care navigation. Simulated data, no real patients.
          </p>
        </div>
        <a
          href={DEMO_URL}
          target="_blank"
          rel="noopener"
          className="inline-flex shrink-0 items-center gap-2 rounded-full bg-[#1f2b37] px-4 py-2 text-[14px] font-medium text-white hover:bg-[#2a3947]"
        >
          Open full screen
          <ExternalLink size={15} aria-hidden />
        </a>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden rounded-[18px] border border-[#e5e7eb] bg-white shadow-[0_2px_4px_rgba(17,24,39,0.04),0_10px_24px_-8px_rgba(31,43,55,0.14)]">
        <iframe title="Roundstone demo" src={DEMO_URL} className="h-full w-full border-0" />
      </div>
    </div>
  );
}
