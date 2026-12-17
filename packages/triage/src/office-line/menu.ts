/**
 * Read a phone menu's options out of what was heard ("For appointments, press
 * 2", "Press 0 for the operator", "Para citas, oprima 1", "say appointments or
 * billing"). Pure. Options are collected across lines as the menu plays.
 */

export interface MenuOption {
  /** "0"-"9", "*", "#", or a word to say for speech menus. */
  key: string;
  /** What the option is for, in the menu's own words (capped). */
  label: string;
  via: 'press' | 'say';
}

const NUMBER_WORDS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  star: '*', asterisk: '*', pound: '#', hash: '#',
  cero: '0', uno: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9',
};

function keyOf(raw: string): string | null {
  const word = raw.toLowerCase();
  if (/^[0-9*#]$/.test(word)) return word;
  return NUMBER_WORDS[word] ?? null;
}

function cleanLabel(raw: string): string {
  return raw
    .replace(/^\s*(?:the\s+|a\s+|an\s+)/i, '')
    .replace(/[,;:.]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

const PRESS = '(?:press|push|dial|select|enter)';
const ES_PRESS = '(?:oprima|marque|presione|pulse)';
const KEY = '(\\d|zero|oh|one|two|three|four|five|six|seven|eight|nine|star|asterisk|pound|hash)';
const ES_KEY = '(\\d|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)';

const PATTERNS: Array<{ re: RegExp; keyGroup: number; labelGroup: number }> = [
  // "For appointments, press 2" / "To speak with a nurse, press 3" / "If you are a new patient, press 1"
  { re: new RegExp(`\\b(?:for|to|if\\s+you(?:'re|\\s+are|\\s+would\\s+like\\s+to|\\s+need\\s+to|\\s+want\\s+to|\\s+are\\s+calling\\s+(?:to|about|for))?)\\s+([^.;]{2,80}?),?\\s+(?:please\\s+)?${PRESS}\\s+(?:the\\s+)?(?:number\\s+)?${KEY}\\b`, 'gi'), keyGroup: 2, labelGroup: 1 },
  // "Press 0 for the operator" / "Press 2 to schedule"
  { re: new RegExp(`\\b${PRESS}\\s+(?:the\\s+)?(?:number\\s+)?${KEY}\\s+(?:for|to|if)\\s+([^.;,]{2,80})`, 'gi'), keyGroup: 1, labelGroup: 2 },
  // "Para citas, oprima 1"
  { re: new RegExp(`\\bpara\\s+([^.;]{2,60}?),?\\s+${ES_PRESS}\\s+(?:el\\s+)?(?:n[uú]mero\\s+)?${ES_KEY}\\b`, 'gi'), keyGroup: 2, labelGroup: 1 },
  // "Oprima 1 para citas"
  { re: new RegExp(`\\b${ES_PRESS}\\s+(?:el\\s+)?(?:n[uú]mero\\s+)?${ES_KEY}\\s+para\\s+([^.;,]{2,60})`, 'gi'), keyGroup: 1, labelGroup: 2 },
];

const SAY_LIST = /\b(?:you\s+can\s+)?say\s+((?:["“]?[a-z]+(?:\s+[a-z]+)?["”]?\s*(?:,\s*|\s+or\s+|,\s*or\s+)?){1,6})/gi;

export function parseMenuOptions(text: string): MenuOption[] {
  const found: MenuOption[] = [];
  const seen = new Set<string>();
  const add = (option: MenuOption) => {
    const id = `${option.via}:${option.key}`;
    if (!option.label || seen.has(id)) return;
    seen.add(id);
    found.push(option);
  };
  const normalized = text.replace(/\s+/g, ' ');
  for (const { re, keyGroup, labelGroup } of PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(normalized); m; m = re.exec(normalized)) {
      const key = keyOf(m[keyGroup]);
      if (key) add({ key, label: cleanLabel(m[labelGroup]), via: 'press' });
    }
  }
  SAY_LIST.lastIndex = 0;
  for (let m = SAY_LIST.exec(normalized); m; m = SAY_LIST.exec(normalized)) {
    for (const part of m[1].split(/,|\bor\b/i)) {
      const word = part.replace(/["“”]/g, '').trim().toLowerCase();
      if (word && word.split(' ').length <= 2 && !/^(?:the|a|an|for|example)$/.test(word)) add({ key: word, label: word, via: 'say' });
    }
  }
  return found;
}
