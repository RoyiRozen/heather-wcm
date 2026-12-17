/**
 * /signup/quick/handout — the printable discharge handout (2026-09-27). Public,
 * no PHI. (/join/handout redirects here.)
 *
 * One generic QR for every patient: {base}/signup/quick?src=discharge, where base is
 * VITE_PUBLIC_JOIN_BASE_URL (so a sheet printed from localhost still opens on
 * a phone) or this page's own origin. A nurse hands it over at discharge.
 */

import { QRCodeSVG } from 'qrcode.react';
import BrandLogo from '../components/BrandLogo';
import { BrandWaves } from '../components/command-center/primitives';
import { buildJoinUrl } from '../lib/join-flow';

const PRINT_CSS = `
@media print {
  @page { size: letter portrait; margin: 0.5in; }
  html, body { background: #fff !important; background-image: none !important; }
  .join-handout-screen-only { display: none !important; }
  .join-handout-sheet { box-shadow: none !important; border: none !important; margin: 0 !important; max-width: none !important; }
  .join-handout-page { padding: 0 !important; min-height: 0 !important; background: #fff !important; }
}
`;

export default function JoinHandoutPage() {
  const joinUrl = buildJoinUrl(import.meta.env.VITE_PUBLIC_JOIN_BASE_URL, window.location.origin);
  const pointsAtLocalhost = /\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/)/.test(joinUrl);

  return (
    <div className="join-handout-page mc-app relative flex min-h-screen flex-col items-center bg-soft-gradient px-4 py-10 text-[var(--mc-ink)]">
      <style>{PRINT_CSS}</style>
      <div className="join-handout-screen-only">
        <BrandWaves />
      </div>

      <div className="join-handout-screen-only relative z-10 mb-6 flex w-full max-w-[720px] flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-[var(--fg-muted)]">Printable discharge handout · same code for every patient</p>
        <button
          type="button"
          onClick={() => window.print()}
          className="rounded-[18px] bg-[#D2553F] px-5 py-2.5 text-sm font-semibold text-white shadow-[0_14px_32px_rgba(210,85,63,0.24)] transition-colors hover:bg-[#B9452F]"
        >
          Print handout
        </button>
      </div>

      {pointsAtLocalhost && (
        <div
          role="alert"
          className="join-handout-screen-only relative z-10 mb-6 w-full max-w-[720px] rounded-2xl border border-[rgba(253,182,170,0.35)] bg-[rgba(253,182,170,0.14)] px-4 py-3 text-sm text-[#8a594f]"
        >
          This code points to {joinUrl}, which a phone can't open. Set VITE_PUBLIC_JOIN_BASE_URL to the public
          address before printing.
        </div>
      )}

      <article className="join-handout-sheet relative z-10 w-full max-w-[720px] rounded-[32px] border border-white/70 bg-white p-8 shadow-[0_24px_80px_rgba(17,44,75,0.12)] sm:p-12">
        <BrandLogo variant="horizontal" className="h-9 w-auto" />

        <h1 className="mt-8 text-[28px] font-semibold leading-tight text-[#1f2b37]">
          Stay connected after you leave the hospital
        </h1>
        <p className="mt-3 text-base leading-7 text-[var(--fg-muted)]">
          Scan the code with your phone's camera to meet Heather, your MedComm care companion. She'll help your
          care team check in on you after you get home.
        </p>

        <div className="mt-8 flex flex-col items-center gap-8 sm:flex-row sm:items-start">
          <div className="flex shrink-0 flex-col items-center">
            <div className="rounded-[20px] border border-[rgba(175,207,241,0.6)] bg-white p-4">
              <QRCodeSVG
                value={joinUrl}
                size={208}
                level="M"
                marginSize={0}
                fgColor="#1f2b37"
                title="Scan to join MedComm"
              />
            </div>
            <p className="mt-3 max-w-[240px] break-all text-center text-xs text-[var(--fg-muted)]">{joinUrl}</p>
          </div>

          <ol className="flex-1 space-y-4 text-base leading-7">
            {[
              'Open your phone camera and point it at the code.',
              'Tap the link that appears.',
              'Tell Heather your first name and your mobile number.',
            ].map((text, index) => (
              <li key={text} className="flex gap-4">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#FBE7E0] text-sm font-semibold text-[#D2553F]">
                  {index + 1}
                </span>
                <span className="pt-0.5">{text}</span>
              </li>
            ))}
          </ol>
        </div>

        <p lang="es" className="mt-8 rounded-2xl bg-[rgba(175,207,241,0.16)] px-5 py-4 text-sm leading-6 text-[#33526f]">
          <strong className="font-semibold">¿Prefiere español?</strong> Escanee el mismo código con la cámara de su
          teléfono y toque «Español» para continuar en español.
        </p>

        <footer className="mt-8 border-t border-[var(--border)] pt-5 text-sm leading-6 text-[var(--fg-muted)]">
          <p className="font-semibold text-[#D2553F]">In an emergency, always call 911.</p>
          <p className="mt-1">
            Message &amp; data rates may apply. You can reply STOP to any text to opt out.
          </p>
        </footer>
      </article>
    </div>
  );
}
