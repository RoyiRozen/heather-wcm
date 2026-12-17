/**
 * F7 (ED pilot program 2026-10-16, always on): medicine names come from the
 * papers or the medication reference's own row, and each medicine carries only
 * its OWN bracketed name. On Oct 16 phenazopyridine (AZO, Pyridium) was
 * introduced as "acetaminophen, also called AZO or Pyridium".
 *
 * Two parts:
 *  - a standing prompt line (ED_MEDICINE_NAMES_*), rendered just before the
 *    MEDICINE AMOUNTS line on every ED medicine stage and ED texts;
 *  - a deterministic guard on the medication lines Heather reads from: a
 *    trailing "or"/"and" left by a wrapped list ("Acetaminophen (Tylenol), or")
 *    is dropped, and a bracket that names ANOTHER medicine's brand (and none of
 *    this medicine's own names) is removed.
 * Pure except for the cached medication-reference read.
 */
import { loadEdMedicationReference, normalizeMedName } from '../ed-knowledge';
import type { EdMedicationReference } from '../ed-knowledge/types';

export const ED_MEDICINE_NAMES_EN = `- MEDICINE NAMES: Call each medicine by its everyday name: the common name for it on their papers (in its own brackets, or after "commonly known as"), or the brand most people know from the medication reference; otherwise its short main name without salt or form words (diclofenac, not "diclofenac sodium oral"). Say ONE name, never two together. When their list gives a medicine two names, like "Cyclobenzaprine (Flexeril)", say the one most people know, usually the brand in the brackets: "Flexeril", not "cyclobenzaprine" and not both. If they ask what the medicine is called or say a name is hard, give that same everyday name again with what it is for ("It's Flexeril, the muscle relaxer"), never the long name. Say the strength only when you tell them how much to take. A tablet size is not a dose: "325 mg tablet" on one line and "take 650 mg" on another means two 325 mg tablets, the same medicine and the same plan. Never call that a different strength, a mix-up or something to check with the nurse; say the dose as written and, if it helps, how many tablets that is ("650 milligrams, which is two tablets"). Only when two lines give different amounts to TAKE for the same medicine, say once that the papers show two amounts and their nurse or pharmacist can confirm which one. Say the full name as the papers write it only if the patient asks for it or is unsure which medicine you mean. Give each medicine only its OWN other names; never give one medicine another medicine's brand name. For example, AZO and Pyridium are other names for phenazopyridine, and Tylenol is acetaminophen's. If you are not sure which name goes with which medicine, use its short main name from the papers. When a papers line gives a medicine a second name (the papers' "acetaminophen" with "Tylenol"), that second name is its everyday name: say "Tylenol" alone, never both names together. WHERE TO GET A MEDICINE: these common medicines are sold at any pharmacy or store without a prescription: AZO (phenazopyridine), Tylenol (acetaminophen), Advil or Motrin (ibuprofen), Aleve (naproxen), Pepcid (famotidine), Imodium (loperamide), Tums, Benadryl (diphenhydramine), Claritin (loratadine), Zyrtec (cetirizine), MiraLAX and Colace. If they do not have one of these, say they can buy it at any pharmacy or store, and that the amount their papers give still applies; if their papers also list a pharmacy for it, you may add that it was sent there too. Every other new medicine on their papers (an antibiotic, a blood pressure medicine, any other prescription) needs a prescription: they pick it up at the pharmacy their papers list for it, or the pharmacy they usually use if none is listed. Say a pharmacy's phone number or address only if they ask for it.`;

export const ED_MEDICINE_NAMES_ES = `- NOMBRES DE LOS MEDICAMENTOS: Llama a cada medicamento por su nombre de todos los días: el nombre común que tiene en sus documentos (entre sus propios paréntesis, o después de "también conocido como"), o la marca que la mayoría conoce según la referencia de medicamentos; si no, su nombre principal corto sin palabras de sal o de forma (diclofenaco, no "diclofenaco sódico oral"). Di UN solo nombre, nunca dos juntos. Cuando su lista le da dos nombres a un medicamento, como "Cyclobenzaprine (Flexeril)", di el que más gente conoce, normalmente la marca entre paréntesis: "Flexeril", no "ciclobenzaprina" ni los dos. Si preguntan cómo se llama el medicamento o dicen que un nombre es difícil, repite ese mismo nombre de todos los días con para qué es ("Es Flexeril, el relajante muscular"), nunca el nombre largo. Di la dosis solo cuando le digas cuánto tomar. El tamaño de una tableta no es una dosis: "tableta de 325 mg" en una línea y "tome 650 mg" en otra significa dos tabletas de 325 mg, el mismo medicamento y el mismo plan. Nunca digas que es otra dosis, un error o algo que confirmar con la enfermera; di la dosis como está escrita y, si ayuda, cuántas tabletas son ("650 miligramos, o sea dos tabletas"). Solo cuando dos líneas den cantidades distintas para TOMAR del mismo medicamento, di una vez que los papeles muestran dos cantidades y que su enfermera o farmacéutico puede confirmar cuál es. Di el nombre completo como lo escriben los documentos solo si el paciente lo pide o no sabe de qué medicamento hablas. Da a cada medicamento solo SUS PROPIOS otros nombres; nunca le des a un medicamento la marca de otro. Por ejemplo, AZO y Pyridium son otros nombres de la fenazopiridina, y Tylenol es el del acetaminofén. Si no estás segura de qué nombre va con qué medicamento, usa su nombre principal corto de los documentos. Cuando una línea de los papeles le da a un medicamento un segundo nombre (el "acetaminophen" de los papeles con "Tylenol"), ese segundo nombre es su nombre de todos los días: di solo "Tylenol", nunca los dos nombres juntos. DÓNDE CONSEGUIR UN MEDICAMENTO: estos medicamentos comunes se venden en cualquier farmacia o tienda sin receta: AZO (fenazopiridina), Tylenol (acetaminofén), Advil o Motrin (ibuprofeno), Aleve (naproxeno), Pepcid (famotidina), Imodium (loperamida), Tums, Benadryl (difenhidramina), Claritin (loratadina), Zyrtec (cetirizina), MiraLAX y Colace. Si no tienen uno de estos, di que lo pueden comprar en cualquier farmacia o tienda, y que la cantidad que dicen sus papeles sigue valiendo; si sus papeles también indican una farmacia para él, puedes añadir que también lo enviaron allí. Cualquier otro medicamento nuevo de sus papeles (un antibiótico, un medicamento para la presión, cualquier otra receta) necesita receta: lo recogen en la farmacia que indican sus papeles para él, o en la farmacia que usan siempre si no indican ninguna. Di el teléfono o la dirección de una farmacia solo si lo piden.`;

/**
 * Brand names on Dele's templates that the generated reference does not carry
 * (the reference row for phenazopyridine lists only "azo"). Source: Provider
 * Discharge Instructions, UTI: "phenazopyridine (AZO, Pyridium)".
 */
const EXTRA_ALIASES: Readonly<Record<string, string>> = { pyridium: 'phenazopyridine' };

/** Drop a dangling list conjunction: "Acetaminophen (Tylenol), or" -> "Acetaminophen (Tylenol)". */
export function stripDanglingConjunction(text: string): string {
  let out = text;
  let previous: string;
  do {
    previous = out;
    out = out.replace(/[\s,;:]+(?:or|and)\s*$/i, '').replace(/[\s,;:]+$/, '');
  } while (out !== previous);
  return out;
}

interface AliasIndex {
  /** Normalized name (generic or brand) -> the generics it belongs to (single-generic rows only). */
  ownerOf: Map<string, Set<string>>;
}

let cachedIndex: { ref: EdMedicationReference | null; index: AliasIndex } | undefined;

function aliasIndex(ref: EdMedicationReference | null): AliasIndex {
  if (cachedIndex && cachedIndex.ref === ref) return cachedIndex.index;
  const ownerOf = new Map<string, Set<string>>();
  const add = (name: string, generic: string) => {
    const key = normalizeMedName(name);
    if (key.length < 3) return;
    const set = ownerOf.get(key) ?? new Set<string>();
    set.add(generic);
    ownerOf.set(key, set);
  };
  for (const m of ref?.medications ?? []) {
    // Combined rows ("Acetaminophen / Ibuprofen") say nothing about which name is whose.
    if (m.generics.length !== 1) continue;
    const generic = normalizeMedName(m.generics[0]);
    add(m.generics[0], generic);
    for (const b of m.brands) add(b, generic);
  }
  for (const [alias, generic] of Object.entries(EXTRA_ALIASES)) add(alias, generic);
  const index = { ownerOf };
  cachedIndex = { ref, index };
  return index;
}

/** The generics a head name (the words before a bracket) belongs to, from its last known word run. */
function headGenerics(head: string, index: AliasIndex): Set<string> {
  const words = normalizeMedName(head).split(' ').filter(Boolean);
  const found = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    for (let j = words.length; j > i; j--) {
      const owners = index.ownerOf.get(words.slice(i, j).join(' '));
      if (owners) owners.forEach((g) => found.add(g));
    }
  }
  return found;
}

let cachedBrands: { ref: EdMedicationReference | null; brands: Map<string, { brand: string; all: string[] }> } | undefined;

/**
 * Generic -> the everyday brand the reference shows in brackets in its display
 * name ("Cyclobenzaprine (Flexeril)" -> Flexeril). Only single-generic rows whose
 * first bracket name is one of the row's own brands, so labels such as
 * "(with or without epinephrine)" never become a name.
 */
function referenceBrands(ref: EdMedicationReference | null): Map<string, { brand: string; all: string[] }> {
  if (cachedBrands && cachedBrands.ref === ref) return cachedBrands.brands;
  const brands = new Map<string, { brand: string; all: string[] }>();
  for (const m of ref?.medications ?? []) {
    if (m.generics.length !== 1) continue;
    const first = /\(([^(),]+)/.exec(m.displayName ?? '')?.[1]?.trim();
    if (!first || !m.brands.some((b) => normalizeMedName(b) === normalizeMedName(first))) continue;
    const generic = normalizeMedName(m.generics[0]);
    if (generic.length >= 3 && !brands.has(generic)) brands.set(generic, { brand: first, all: m.brands.map(normalizeMedName) });
  }
  cachedBrands = { ref, brands };
  return brands;
}

/**
 * Nov 4, 2026 (Poppy's in-ED call: papers said only "Cyclobenzaprine 5 mg", so
 * Heather said "cyclobenzaprine"): a line that names a medicine with no bracket
 * gets the reference's everyday brand right after the name ("Cyclobenzaprine
 * (Flexeril) 5 mg"), so MEDICINE NAMES has the common name to use. A line that
 * already names one of that medicine's brands is left as it is.
 */
export function withReferenceBrand(
  line: string,
  ref: EdMedicationReference | null = loadEdMedicationReference()
): string {
  const brands = referenceBrands(ref);
  const words = ` ${normalizeMedName(line)} `;
  for (const [generic, { brand, all }] of brands) {
    const escaped = generic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s-]+');
    const match = new RegExp(`\\b${escaped}\\b`, 'i').exec(line);
    if (match) {
      if (all.some((b) => words.includes(` ${b} `))) return line;
      const end = match.index + match[0].length;
      return `${line.slice(0, end)} (${brand})${line.slice(end)}`;
    }
  }
  return line;
}

/**
 * Guard one medication line. Removes a bracket that names another known
 * medicine and none of this medicine's own names; keeps brackets with doses,
 * frequencies, or names it does not know. Never adds words.
 */
export function guardMedicationLineAliases(
  line: string,
  ref: EdMedicationReference | null = loadEdMedicationReference()
): string {
  let out = stripDanglingConjunction(line);
  const index = aliasIndex(ref);
  out = out.replace(/\s*\(([^()]*)\)/g, (match, inner: string, offset: number) => {
    const head = out.slice(0, offset);
    const own = headGenerics(head, index);
    if (own.size === 0) return match;
    const names = inner
      .split(/,|\/|\bor\b|\band\b/i)
      .map((n) => normalizeMedName(n))
      .filter((n) => n.length >= 3);
    let other = false;
    for (const n of names) {
      const owners = index.ownerOf.get(n);
      if (!owners) continue;
      if ([...owners].some((g) => own.has(g))) return match; // at least one of its own names
      other = true;
    }
    return other ? '' : match;
  });
  return out;
}
