/**
 * Build-time prerender for the marketing routes.
 *
 * Runs after `vite build` (see package.json "build"). It:
 *   1. Builds src/entry-prerender.tsx as an SSR bundle and renders the landing
 *      page to static HTML.
 *   2. Preserves the untouched SPA shell as dist/app.html — vercel.json's
 *      catch-all falls back to it, so app routes (/dashboard, …) never flash
 *      landing content and stay noindexed.
 *   3. Writes a prerendered index.html for every marketing route in
 *      LANDING_ROUTE_META (/, /landing, /evidence, /safety) with
 *      per-route <title>, meta description, canonical, and
 *      og:url. Vercel's `handle: filesystem` serves these before the SPA
 *      fallback, so crawlers and AI agents get full HTML with zero JS.
 */
import { build } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.resolve(frontendDir, '../dist');
const ssrOutDir = path.resolve(frontendDir, 'dist-ssr');

const ORIGIN = 'https://www.medcomm.app';

function escapeHtml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// 1) SSR bundle
await build({
  root: frontendDir,
  logLevel: 'warn',
  configFile: path.join(frontendDir, 'vite.config.ts'),
  build: {
    ssr: 'src/entry-prerender.tsx',
    outDir: ssrOutDir,
    emptyOutDir: true,
  },
});

const bundlePath = path.join(ssrOutDir, 'entry-prerender.js');
const { render, LANDING_ROUTE_META } = await import(pathToFileURL(bundlePath).href);

const template = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');

// 2) SPA shell for app routes — noindex; robots.txt also disallows them.
const appShell = template.replace(
  '</head>',
  '    <meta name="robots" content="noindex" />\n  </head>'
);
fs.writeFileSync(path.join(distDir, 'app.html'), appShell);

// 3) Prerendered marketing routes.
let appHtml = render();
// Reveal-on-scroll sections ship visible in the static snapshot so crawlers
// don't read the content as hidden. React re-mounts and re-animates on load.
appHtml = appHtml
  .replaceAll('landing-reveal', 'landing-reveal is-visible')
  .replaceAll('opacity-0 translate-y-4', 'opacity-100 translate-y-0');

for (const meta of LANDING_ROUTE_META) {
  const canonical = `${ORIGIN}${meta.canonicalPath}`;
  let html = template.replace('<div id="root"></div>', `<div id="root">${appHtml}</div>`);
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(meta.title)}</title>`);
  html = html.replace(
    /<meta\s+name="description"\s+content="[\s\S]*?"\s*\/>/,
    `<meta name="description" content="${escapeHtml(meta.description)}" />`
  );
  html = html.replace(
    /<meta property="og:url" content="[^"]*" \/>/,
    `<meta property="og:url" content="${canonical}" />`
  );
  html = html.replace('</head>', `    <link rel="canonical" href="${canonical}" />\n  </head>`);

  const outFile =
    meta.path === '/'
      ? path.join(distDir, 'index.html')
      : path.join(distDir, meta.path.replace(/^\//, ''), 'index.html');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, html);
  console.log(`prerendered ${meta.path} -> ${path.relative(distDir, outFile)}`);
}

fs.rmSync(ssrOutDir, { recursive: true, force: true });
console.log('prerender complete');
