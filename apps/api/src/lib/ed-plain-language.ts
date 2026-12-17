/**
 * Plain language on ED calls and texts (2026-11-04, ED only; heart failure is
 * untouched). The shared LANGUAGE STYLE block already said "plain words", but
 * on ED calls Heather still read medical words off the papers ("cervicogenic
 * headache") and full medicine names ("cyclobenzaprine 5 milligrams"). These
 * two lines are added to that block where ED builds its prompts (the call
 * composite and stages, and the ED text prompt); HF_STYLE_RULES itself is not
 * changed. The brand examples always name their own medicine (the F7 rule).
 * The third line (2026-11-04) drops hesitation filler ("let me think", "one
 * moment"): it makes Heather sound unsure. A confident action line before an
 * alert ("Let me take care of that", the escalation spine) is not filler.
 * Wording pending Brock and Nadine.
 */
import {
  HF_STYLE_RULES_EN,
  HF_STYLE_RULES_ES,
} from '../../../../packages/models/src/hf-system-prompt';

export const ED_PLAIN_WORDS_RULE_EN = `- Everyday words only. Do not repeat a medical word from the papers or the chart (for example "cervicogenic", "anticipatory", "acute", "benign", "edema", "PRN", "orally"). Say what it means instead ("a headache that comes from your neck", "swelling", "only when you need it", "by mouth"). If you have to use the medical word, explain it right away in a few plain words. No figures of speech either ("a snapshot", "a red flag", "the big picture"): say it plainly ("the tests tell you about today").`;

export const ED_PLAIN_MEDICINE_NAMES_RULE_EN = `- Medicine names: call each medicine by the everyday name people use for it. Use the brand most people know when it has one (Tylenol for acetaminophen, Advil for ibuprofen), otherwise just its short main name (diclofenac, not "diclofenac sodium oral"). Leave out salt and form words like sodium, hydrochloride, oral or tablet. Say the full name only if they ask for it or are unsure which medicine you mean. Only ever use a name that belongs to that same medicine.`;

export const ED_PLAIN_WORDS_RULE_ES = `- Solo palabras de todos los días. No repitas una palabra médica de los documentos o del expediente (por ejemplo "cervicogénica", "anticipatoria", "aguda", "benigno", "edema", "PRN", "por vía oral"). Di lo que significa ("un dolor de cabeza que viene del cuello", "hinchazón", "solo cuando lo necesite", "por la boca"). Si tienes que usar la palabra médica, explícala enseguida con pocas palabras sencillas. Tampoco uses comparaciones ni figuras ("una foto del momento", "una señal roja", "el panorama general"): dilo de forma sencilla ("las pruebas hablan de hoy").`;

export const ED_PLAIN_MEDICINE_NAMES_RULE_ES = `- Nombres de los medicamentos: llama a cada medicamento por el nombre que la gente usa todos los días. Usa la marca que la mayoría conoce cuando la tiene (Tylenol para el acetaminofén, Advil para el ibuprofeno); si no, solo su nombre principal corto (diclofenaco, no "diclofenaco sódico oral"). Omite palabras de sal o de forma como sódico, clorhidrato, oral o tableta. Di el nombre completo solo si lo pide o no sabe de qué medicamento hablas. Usa solo nombres que sean de ese mismo medicamento.`;

export const ED_NO_FILLER_RULE_EN = `- No filler or hesitation phrases. Never say "let me think", "let me see", "hmm", "um", "let me check", "let me look", "one moment", "give me a second", "bear with me", "let me just confirm" or "let me note that". They make you sound unsure. Speak with confidence: go straight to the answer or the next question, and use your tools without announcing them.`;

export const ED_NO_FILLER_RULE_ES = `- Sin muletillas ni frases de duda. Nunca digas "déjame pensar", "a ver", "mmm", "eh", "déjame revisar", "déjame ver", "un momento", "dame un segundo", "permítame confirmar" o "déjame anotarlo". Te hacen sonar insegura. Habla con seguridad: ve directo a la respuesta o a la siguiente pregunta, y usa tus herramientas sin anunciarlas.`;

/**
 * Nov 4, 2026 (Ankit's calls: "let me think through your next steps", "one moment
 * while I adjust your call time", each spoken right before a tool call). The voice
 * model speaks a preamble before a tool unless the prompt says not to; this is the
 * dedicated section that says so, with the one exception the emergency rules need.
 */
/** ED_SILENT_TOOLS, read on every call; on unless set to false/0/off (then the prompt is as before). */
export function isEdSilentToolsEnabled(): boolean {
  const v = process.env.ED_SILENT_TOOLS?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

export const ED_SILENT_TOOLS_EN = `=== TOOLS ARE SILENT ===
- Call tools without saying anything first. No preamble before a tool: never "let me think", "let me think through what matters", "let me check", "let me note that", "one moment" or "I'll make a note". After the tool, say what matters in the same reply as your next question.
- One exception: when they bring up a new or worse symptom and you check it with a tool, say one short line first, in your own words fitted to what they said: thank them, show you heard how it feels (only if it fits: "uncomfortable" for pain, "worrying" for something scary, nothing for a small thing), and say you will ask a few more questions about it, naming it in their words. For example: "Thanks for telling me. That sounds uncomfortable. Let me ask a few more questions about this new belly pain." Never say the same line twice in a call. After the tool, ask your question; do not thank them or say it sounds uncomfortable again.
- The other exception: safety guidance for a symptom (tell the nurse or doctor now, or call 911) is said FIRST, before the alert tool, exactly as the emergency rules say. That is not a preamble.`;

export const ED_SILENT_TOOLS_ES = `=== LAS HERRAMIENTAS SON SILENCIOSAS ===
- Usa las herramientas sin decir nada antes. Nada de frases antes de una herramienta: nunca "déjame pensar", "déjame pensar qué es lo más importante", "déjame revisar", "déjame anotarlo", "un momento" o "voy a anotarlo". Después de la herramienta, di lo importante en la misma respuesta que tu siguiente pregunta.
- Una excepción: cuando mencionen un síntoma nuevo o peor y lo revises con una herramienta, di primero una sola frase corta, con tus propias palabras según lo que dijeron: dales las gracias, muestra que entiendes cómo se siente (solo si cabe), y di que vas a hacer unas preguntas más sobre eso, nombrándolo con sus palabras. Nunca digas la misma frase dos veces en una llamada. Por ejemplo: "Gracias por decírmelo. Eso suena incómodo. Déjeme hacerle unas preguntas más sobre este nuevo dolor de barriga." Después de la herramienta, haz tu pregunta; no vuelvas a dar las gracias ni a decir que suena incómodo.
- La otra excepción: la indicación de seguridad ante un síntoma (dígaselo ahora a su enfermera o médico, o llame al 911) se dice PRIMERO, antes de la herramienta de alerta, tal como dicen las reglas de emergencia. Eso no es una frase de relleno.`;

/** The shared LANGUAGE STYLE block with the ED lines, before its closing tone line. */
export function edStyleRules(lang: 'en' | 'es'): string {
  const base = lang === 'es' ? HF_STYLE_RULES_ES : HF_STYLE_RULES_EN;
  const added =
    lang === 'es'
      ? [ED_PLAIN_WORDS_RULE_ES, ED_PLAIN_MEDICINE_NAMES_RULE_ES, ED_NO_FILLER_RULE_ES]
      : [ED_PLAIN_WORDS_RULE_EN, ED_PLAIN_MEDICINE_NAMES_RULE_EN, ED_NO_FILLER_RULE_EN];
  const lines = base.split('\n');
  return [...lines.slice(0, -1), ...added, lines[lines.length - 1]].join('\n');
}
