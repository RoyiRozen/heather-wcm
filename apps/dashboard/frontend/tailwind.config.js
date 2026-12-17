/**
 * MedComm brand scales.
 *
 * Tailwind's stock palette (blue-600, red-500, green-100, yellow-700…) is
 * remapped onto scales grown from the brand accents, so every page that was
 * written against stock class names renders on-brand without a per-file
 * rewrite. The anchor stops are the tokens in lib/command-center/tokens.css:
 *   sky      300 #A7CFF2 (Sky)       600 #4E7BA6 (Sky-deep)
 *   coral    400 #F27F68 (Coral)     600 #D2553F (High)       100 #FBE7E0
 *   sand     600 #B57A43 (Watch)     100 #F8EADB
 *   sage     600 #4E8C73 (Stable)    100 #E5F0EA
 *   lavender 300 #BBBAD9 (Lavender)  600 #6F6EA8 (Lavender-deep)
 *   blush    400 #D99B96 (Rose)
 * Pale stops (50–200) are fills only; use 600+ for coloured text (CLAUDE.md).
 * gray-200 stays #e5e7eb — the landing page borders depend on it.
 */
const neutral = {
  50: '#f8f9fa',
  100: '#f1f3f5',
  200: '#e5e7eb',
  300: '#d3d7de',
  400: '#9aa1ab',
  500: '#6b7280',
  600: '#4b5563',
  700: '#374151',
  800: '#1f2b37',
  900: '#111111',
  950: '#0b0b0b',
};

const sky = {
  50: '#f3f8fd',
  100: '#e6f1fb',
  200: '#cce3f7',
  300: '#a7cff2',
  400: '#7fb2e0',
  500: '#5e93c4',
  600: '#4e7ba6',
  700: '#3f6589',
  800: '#33526f',
  900: '#2a4259',
  950: '#1b2b3b',
};

const coral = {
  50: '#fdf4f1',
  100: '#fbe7e0',
  200: '#f8d2c7',
  300: '#f5b3a2',
  400: '#f27f68',
  500: '#e3674f',
  600: '#d2553f',
  700: '#b04431',
  800: '#8c3829',
  900: '#6f2e23',
  950: '#3e1912',
};

const sand = {
  50: '#fcf6ee',
  100: '#f8eadb',
  200: '#f0d8bb',
  300: '#e5bf92',
  400: '#d4a169',
  500: '#c48b50',
  600: '#b57a43',
  700: '#946237',
  800: '#774f2f',
  900: '#5f4028',
  950: '#352313',
};

const sage = {
  50: '#f2f8f5',
  100: '#e5f0ea',
  200: '#cbe1d5',
  300: '#a5cab7',
  400: '#78ae95',
  500: '#5c9a7f',
  600: '#4e8c73',
  700: '#3f725d',
  800: '#345c4c',
  900: '#2b4b3f',
  950: '#162a22',
};

const lavender = {
  50: '#f7f7fb',
  100: '#ededf6',
  200: '#dbdaec',
  300: '#bbbad9',
  400: '#9c9bc6',
  500: '#8382b5',
  600: '#6f6ea8',
  700: '#5a598b',
  800: '#4a4971',
  900: '#3d3c5c',
  950: '#232238',
};

const blush = {
  50: '#fcf6f5',
  100: '#f8eae9',
  200: '#f0d4d2',
  300: '#e5b6b2',
  400: '#d99b96',
  500: '#c9807a',
  600: '#b36660',
  700: '#93514c',
  800: '#784340',
  900: '#633937',
  950: '#361d1c',
};

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        bg: 'var(--bg)',
        'bg-elevated': 'var(--bg-elevated)',
        fg: 'var(--fg)',
        'fg-muted': 'var(--fg-muted)',
        border: 'var(--border)',
        brand: {
          primary: 'var(--brand-primary)',
          accent: 'var(--brand-accent)',
        },
        // Brand scales under their own names…
        coral,
        sand,
        sage,
        lavender,
        blush,
        // …and every stock hue folded onto the nearest brand scale.
        gray: neutral,
        slate: neutral,
        zinc: neutral,
        neutral,
        stone: neutral,
        blue: sky,
        sky,
        cyan: sky,
        red: coral,
        rose: coral,
        orange: sand,
        amber: sand,
        yellow: sand,
        green: sage,
        emerald: sage,
        teal: sage,
        lime: sage,
        indigo: lavender,
        violet: lavender,
        purple: lavender,
        fuchsia: lavender,
        pink: blush,
      },
      borderRadius: {
        sm: 'var(--radius-sm)',
        md: 'var(--radius-md)',
        lg: 'var(--radius-lg)',
        pill: 'var(--radius-pill)',
      },
      backgroundImage: {
        'brand-gradient': 'var(--mc-grad)',
        'dialog-gradient': 'var(--dialog-grad)',
      },
      fontFamily: {
        sans: [
          'Poppins',
          'Arial',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'Roboto',
          'Helvetica Neue',
          'sans-serif',
        ],
        figtree: [
          'Figtree',
          'Poppins',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'Roboto',
          'Oxygen',
          'Ubuntu',
          'Cantarell',
          'Open Sans',
          'Helvetica Neue',
          'sans-serif',
        ],
      },
    },
  },
  plugins: [],
}
