/**
 * Writes the static, generic discharge-handout QR (no PHI): one code for every
 * patient, pointing at the live /signup/quick page. Local file write only.
 *
 *   node scripts/generate-signup-qr.mjs [baseUrl]
 *   → public/qr/signup-quick-discharge.svg (served at /qr/signup-quick-discharge.svg)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';

const base = (process.argv[2] || 'https://www.medcomm.app').replace(/\/+$/, '');
const url = `${base}/signup/quick?src=discharge`;
const svg = renderToStaticMarkup(
  createElement(QRCodeSVG, { value: url, size: 512, level: 'M', marginSize: 4, fgColor: '#1f2b37', title: url })
);
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/qr/signup-quick-discharge.svg');
fs.writeFileSync(out, `<?xml version="1.0" encoding="UTF-8"?>\n${svg.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')}\n`);
console.log(`Wrote ${path.relative(process.cwd(), out)} → ${url}`);
