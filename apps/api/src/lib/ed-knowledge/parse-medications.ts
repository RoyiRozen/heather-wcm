/**
 * Pure parser for Brock's Medication Reference Guide (flattened to
 * knowledge/ed-discharge/source/brock_rag/medication_reference.csv).
 *
 * One record per CSV row, kept source-faithful: the same drug can appear under
 * several conditions with condition-specific dosing and guidance, and a lookup
 * prefers the row for the patient's own condition.
 *
 * `routeSetting` answers one question for Heather: may she talk about this drug
 * as something the patient takes at home? ED_ONLY drugs (IV/IM, local
 * infiltration, BiPAP, IV fluids) are only ever "you received this in the ED".
 * The patient's own discharge medication list always wins over this default.
 */
import { slugify } from './parse-brock';
import type { EdKbConditionId, KbInteractionPair, KbMedication, RouteSetting } from './types';

export const MEDICATION_FILE = 'brock_rag/medication_reference.csv';

const SHEET_TO_CONDITION: Record<string, EdKbConditionId> = {
  'Low-Risk Chest Pain': 'low_risk_chest_pain',
  'Abdominal Pain': 'abdominal_pain',
  Pneumonia: 'pneumonia',
  URI: 'uri',
  UTI: 'uti',
  Pyelonephritis: 'pyelonephritis',
  Cellulitis: 'cellulitis',
  'Laceration Repair': 'laceration_repair',
  'Asthma-COPD': 'asthma_copd',
  'GI Illness': 'gi_illness',
  Dehydration: 'dehydration',
};

/** RFC 4180 CSV (quoted fields, doubled quotes, embedded commas/newlines). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((f) => f.length)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    if (row.some((f) => f.length)) rows.push(row);
  }
  return rows;
}

/**
 * Rows whose Medication cell does not split cleanly into generic + (brands).
 * Keyed by the exact cell text. Everything else goes through `splitMedicationName`.
 */
const NAME_OVERRIDES: Record<string, { generics: string[]; brands: string[] }> = {
  'Pantoprazole (Protonix) / Omeprazole (Prilosec)': { generics: ['pantoprazole', 'omeprazole'], brands: ['protonix', 'prilosec'] },
  'Aluminum-magnesium hydroxide with simethicone (Maalox, Mylanta) — with or without viscous lidocaine ("GI cocktail")': {
    generics: ['aluminum-magnesium hydroxide with simethicone'],
    brands: ['maalox', 'mylanta', 'gi cocktail'],
  },
  'Aspirin (chewable, 162-324 mg)': { generics: ['aspirin'], brands: [] },
  'Nitroglycerin, sublingual (Nitrostat)': { generics: ['nitroglycerin'], brands: ['nitrostat', 'nitro'] },
  'Colchicine (Colcrys) with an NSAID': { generics: ['colchicine'], brands: ['colcrys'] },
  'Diclofenac 1% gel (Voltaren)': { generics: ['diclofenac gel'], brands: ['voltaren', 'voltaren gel'] },
  'Azithromycin (Zithromax, Z-Pack)': { generics: ['azithromycin'], brands: ['zithromax', 'z-pack', 'z-pak', 'zpack'] },
  'Trimethoprim-Sulfamethoxazole (Bactrim DS)': { generics: ['trimethoprim-sulfamethoxazole'], brands: ['bactrim', 'bactrim ds', 'tmp-smx', 'septra'] },
  'TMP-SMX (Bactrim DS)': { generics: ['trimethoprim-sulfamethoxazole'], brands: ['bactrim', 'bactrim ds', 'tmp-smx', 'septra'] },
  'Vancomycin (IV)': { generics: ['vancomycin'], brands: [] },
  'Cefazolin (Ancef) IV': { generics: ['cefazolin'], brands: ['ancef'] },
  'IV Normal Saline / Lactated Ringer\'s': { generics: ['normal saline', "lactated ringer's"], brands: ['iv fluids'] },
  'Normal Saline 0.9% (IV)': { generics: ['normal saline'], brands: ['iv fluids'] },
  "Lactated Ringer's (IV)": { generics: ["lactated ringer's"], brands: ['iv fluids'] },
  'Dextrose 5% solutions (D5W, D5NS)': { generics: ['dextrose 5%'], brands: ['d5w', 'd5ns'] },
  'Magnesium sulfate (IV)': { generics: ['magnesium sulfate'], brands: [] },
  'Lidocaine 1-2% (with or without epinephrine)': { generics: ['lidocaine'], brands: ['numbing shot'] },
  'LET gel (Lidocaine-Epinephrine-Tetracaine)': { generics: ['lidocaine-epinephrine-tetracaine gel'], brands: ['let gel'] },
  'Tdap / Td vaccine': { generics: ['tdap', 'td'], brands: ['tetanus shot', 'tetanus vaccine'] },
  'Tetanus Immune Globulin (TIG)': { generics: ['tetanus immune globulin'], brands: ['tig'] },
  'Amoxicillin-Clavulanate (Augmentin)': { generics: ['amoxicillin-clavulanate'], brands: ['augmentin'] },
  'Bacitracin / White Petrolatum': { generics: ['bacitracin', 'white petrolatum'], brands: ['vaseline'] },
  'Prednisone / Prednisolone / Methylprednisolone': { generics: ['prednisone', 'prednisolone', 'methylprednisolone'], brands: ['medrol'] },
  'Fluticasone / Budesonide (inhaled)': { generics: ['fluticasone', 'budesonide'], brands: ['flovent', 'pulmicort'] },
  'BiPAP (noninvasive ventilation)': { generics: ['bipap'], brands: [] },
  'Antibiotics for COPD (Azithromycin, Doxycycline, Amoxicillin, TMP-SMX)': {
    generics: ['azithromycin', 'doxycycline', 'amoxicillin', 'trimethoprim-sulfamethoxazole'],
    brands: [],
  },
  'Oral Rehydration Solution (Pedialyte, WHO-ORS)': { generics: ['oral rehydration solution'], brands: ['pedialyte', 'ors'] },
  'Oral Rehydration Solution (ORS)': { generics: ['oral rehydration solution'], brands: ['pedialyte', 'ors'] },
  'Azithromycin (for bacterial gastroenteritis)': { generics: ['azithromycin'], brands: ['zithromax', 'z-pack'] },
  'Saline nasal spray / irrigation': { generics: ['saline nasal spray'], brands: ['neti pot', 'sinus rinse'] },
  'Potassium Chloride (KCl)': { generics: ['potassium chloride'], brands: ['kcl', 'k-dur', 'klor-con'] },
  'Hyoscine (Scopolamine)': { generics: ['hyoscine'], brands: ['scopolamine', 'buscopan'] },
  'Dextromethorphan (Robitussin DM)': { generics: ['dextromethorphan'], brands: ['robitussin dm', 'robitussin', 'delsym'] },
  'Bismuth subsalicylate (Pepto-Bismol)': { generics: ['bismuth subsalicylate'], brands: ['pepto-bismol', 'pepto'] },
};

/** "Ibuprofen (Advil, Motrin)" → generics [ibuprofen], brands [advil, motrin]. */
export function splitMedicationName(cell: string): { generics: string[]; brands: string[] } {
  const override = NAME_OVERRIDES[cell];
  if (override) return override;
  const m = /^([^()]+?)\s*(?:\(([^()]+)\))?\s*$/.exec(cell);
  if (!m) throw new Error(`medication name not parseable, add a NAME_OVERRIDES entry: ${cell}`);
  const generics = m[1].split(/\s*\/\s*/).map((g) => g.trim().toLowerCase()).filter(Boolean);
  const brands = (m[2] ?? '')
    .split(/\s*,\s*/)
    .map((b) => b.trim().toLowerCase())
    .filter(Boolean);
  // "Bactrim DS" → also "bactrim"; "Cipro" stays.
  for (const b of [...brands]) {
    const base = b.replace(/\s+(ds|xr|er|sr)$/i, '');
    if (base !== b && !brands.includes(base)) brands.push(base);
  }
  return { generics, brands };
}

/**
 * Rows the dosage-route rule gets wrong, with the reason shown to reviewers.
 * Everything else: an oral/inhaled/topical/rectal route in the dosing text → HOME,
 * otherwise ED_ONLY.
 */
const ROUTE_OVERRIDES: Record<string, { route: RouteSetting; reason: string }> = {
  'Aspirin (chewable, 162-324 mg)': { route: 'ED_ONLY', reason: 'Chewed once at presentation while ACS was being ruled out; daily aspirin only if separately prescribed.' },
  'Lorazepam (Ativan)': { route: 'ED_ONLY', reason: 'Single dose in the ED; an outpatient course only if separately prescribed.' },
  'Nitroglycerin, sublingual (Nitrostat)': { route: 'HOME', reason: 'Sublingual tablets prescribed for home use.' },
  'LET gel (Lidocaine-Epinephrine-Tetracaine)': { route: 'ED_ONLY', reason: 'Applied to the wound in the ED before repair.' },
  'Acetaminophen / Ibuprofen': { route: 'HOME', reason: 'Oral over-the-counter pain relievers.' },
  'Antibiotics for COPD (Azithromycin, Doxycycline, Amoxicillin, TMP-SMX)': { route: 'HOME', reason: 'Oral antibiotic course taken at home.' },
  'Oral Rehydration Solution (Pedialyte, WHO-ORS)': { route: 'HOME', reason: 'Drunk at home.' },
  'Oral Rehydration Solution (ORS)': { route: 'HOME', reason: 'Drunk at home.' },
};

const HOME_ROUTE_RE = /\bPO\b|\bODT\b|\bMDI\b|\bPR\b|applied|apply|spray|sinus rinse|tablespoon|thin layer|nebulizer|inhaled|mcg BID/i;
const ED_ROUTE_RE = /\bIV\b|\bIM\b|IPAP|mg\/kg|mL\/hr/i;

export function classifyRouteSetting(cell: string, dosage: string): { route: RouteSetting; reason: string } {
  const override = ROUTE_OVERRIDES[cell];
  if (override) return override;
  if (HOME_ROUTE_RE.test(dosage) || !ED_ROUTE_RE.test(dosage)) {
    return { route: 'HOME', reason: 'Dosing includes an oral, inhaled, topical, or rectal route (or no ED-only route).' };
  }
  return { route: 'ED_ONLY', reason: 'Dosing is IV, IM, weight-based infiltration, or a device used only in the ED.' };
}

/** Split an interaction cell on commas outside parentheses. */
function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of text) {
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * "Warfarin (INR may rise with sustained use), isoniazid, carbamazepine" →
 * [{with:'warfarin', note:'INR may rise with sustained use'}, {with:'isoniazid'}, …].
 * A note-less item inherits the note of the next item that has one, because the
 * source writes "carbamazepine, phenytoin (increased hepatotoxicity risk)".
 */
export function parseInteractions(raw: string): KbInteractionPair[] {
  if (!raw.trim() || /^see previous/i.test(raw.trim())) return [];
  const items = splitTopLevel(raw).map((item) => {
    const m = /^(.*?)\s*\((.*)\)\s*$/.exec(item);
    const name = (m ? m[1] : item).trim().replace(/[.;]$/, '');
    return { with: name.toLowerCase(), note: m ? m[2].trim() : '' };
  });
  for (let i = items.length - 2; i >= 0; i--) {
    if (!items[i].note && items[i + 1].note) items[i].note = items[i + 1].note;
  }
  return items.filter((p) => p.with.length > 0);
}

export function parseMedicationCsv(csv: string): KbMedication[] {
  const [header, ...rows] = parseCsv(csv);
  const col = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`medication_reference.csv: missing column "${name}"`);
    return i;
  };
  const c = {
    sheet: col('condition_sheet'),
    med: col('Medication'),
    cls: col('Class'),
    ind: col('Indication'),
    moa: col('Mechanism of Action'),
    dose: col('Common Adult Dosage'),
    se: col('Common Side Effects'),
    sse: col('Severe Side Effects'),
    ddi: col('Key Drug Interactions'),
    food: col('Food & OTC Interactions'),
    how: col('How to Take / Patient Guidance'),
  };
  const seen = new Map<string, number>();
  return rows.map((r): KbMedication => {
    const sheet = r[c.sheet];
    const condition = SHEET_TO_CONDITION[sheet];
    if (!condition) throw new Error(`medication_reference.csv: unknown condition sheet "${sheet}"`);
    const cell = r[c.med].trim();
    const { generics, brands } = splitMedicationName(cell);
    const { route, reason } = classifyRouteSetting(cell, r[c.dose]);
    let id = `edmed:${condition}:${slugify(generics.join('-'))}`;
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    if (n > 1) id = `${id}-${n}`;
    return {
      id,
      generics,
      brands,
      displayName: cell,
      drugClass: r[c.cls].trim(),
      conditions: [condition],
      indication: r[c.ind].trim(),
      mechanism: r[c.moa].trim(),
      commonAdultDosage: r[c.dose].trim(),
      commonSideEffects: r[c.se].trim(),
      severeSideEffects: r[c.sse].trim(),
      keyDrugInteractionsRaw: r[c.ddi].trim(),
      interactions: parseInteractions(r[c.ddi]),
      foodOtcInteractions: r[c.food].trim(),
      howToTake: r[c.how].trim(),
      routeSetting: route,
      routeSettingReason: reason,
      source: { file: MEDICATION_FILE, section: sheet, citations: [] },
    };
  });
}
