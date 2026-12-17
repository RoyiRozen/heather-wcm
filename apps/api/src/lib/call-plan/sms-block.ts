/**
 * Papers-first call plan (WS-D, 6.4.6): the plan as one block of the ED text
 * prompt. Texts carry no teach-back and no red-flag tiers of their own (the text
 * prompt's emergency and WHERE TO GO blocks do that); this block gives Heather
 * what the papers say, so a text reply never names a diagnosis, medicine, dose,
 * appointment or number that is not on them. Pure.
 */
import type { CallPlan } from '../../../../../packages/triage/src/call-plan/types';
import { NAVIGATOR_LINE, clinicReferralLine, pcpFollowUpLineFor } from '../../../../../packages/triage/src/call-plan/lines';
import { conditionNamedOnPapers } from '../../../../../packages/triage/src/call-plan/words';

type Lang = 'en' | 'es';


export function buildCallPlanSmsBlock(plan: CallPlan, language: Lang): string {
  const es = language === 'es';
  const lines: string[] = [es ? '=== LO QUE DICEN SUS PAPELES (plan) ===' : '=== WHAT THEIR PAPERS SAY (call plan) ==='];
  if (conditionNamedOnPapers(plan.condition)) {
    lines.push(es ? `Sus papeles dicen: ${plan.condition.label}.` : `Their papers say: ${plan.condition.label}.`);
  } else if (plan.condition.source === 'ra_confirmed') {
    // R1 WSD-P1-3: the enrollment pick, not the papers' words.
    lines.push(
      es
        ? `La condición elegida en la inscripción: ${plan.condition.label}. Sus papeles no la nombran así; nunca diga que sus papeles lo dicen.`
        : `The condition picked at enrollment: ${plan.condition.label}. Their papers do not name it this way; never say their papers say it.`
    );
  } else {
    lines.push(
      es
        ? 'Sus papeles no nombran un diagnóstico. Nunca nombre uno.'
        : 'Their papers do not name a diagnosis. Never name one.'
    );
  }
  if (plan.medicines.length > 0) {
    lines.push(es ? 'Medicinas que empezaron o les recomendaron hoy (solo estas):' : 'Medicines started or recommended today (only these):');
    for (const m of plan.medicines) {
      const names = m.otherNames.length > 0 ? (es ? ` (también llamado ${m.otherNames.join(', ')})` : ` (also called ${m.otherNames.join(', ')})`) : '';
      const how = m.howToTake ? `: ${m.howToTake}` : '';
      const kind =
        m.kind === 'required'
          ? es
            ? 'tomar todas las dosis'
            : 'take every dose'
          : es
            ? 'solo si lo necesita; está bien no tomarlo'
            : 'only if needed; fine to skip';
      lines.push(`- ${m.name}${names}${how} (${kind})`);
    }
  }
  lines.push(
    es
      ? `Si preguntan por sus medicinas de siempre: "${plan.homeMedicinesNote.es}"`
      : `If they ask about their usual home medicines: "${plan.homeMedicinesNote.en}"`
  );
  const key = plan.warningSigns.er.key.map((s) => s.text);
  if (key.length > 0) {
    lines.push(
      es
        ? `Señales principales para regresar a emergencias: ${key.join('; ')}. ${plan.warningSigns.er.action.es}`
        : `Main reasons to go back to the emergency department: ${key.join('; ')}. ${plan.warningSigns.er.action.en}`
    );
  }
  lines.push(es ? plan.warningSigns.catchAll.es : plan.warningSigns.catchAll.en);
  for (const a of plan.followUp.appointments) {
    const details = [a.with, a.date, a.time, a.place, a.phone].filter(Boolean).join(', ');
    if (details) lines.push(es ? `Cita en sus papeles: ${details}.` : `Visit on their papers: ${details}.`);
  }
  // R3 F-27: the papers' own primary care line, then L7 only when the papers list another visit.
  if (plan.followUp.pcp.when) {
    lines.push(
      es
        ? `Cuándo ver a su médico de cabecera, según sus papeles: ${plan.followUp.pcp.when.replace(/[.\s]+$/, '')}.`
        : `When to see their primary care doctor, from their papers: ${plan.followUp.pcp.when.replace(/[.\s]+$/, '')}.`
    );
  }
  const pcpLine = pcpFollowUpLineFor(plan, es ? 'es' : 'en');
  if (pcpLine) lines.push(pcpLine);
  if (plan.followUp.referrals.some((r) => r.kind === 'patient_navigator')) lines.push(es ? NAVIGATOR_LINE.es : NAVIGATOR_LINE.en);
  for (const r of plan.followUp.referrals.filter((x) => x.kind === 'clinic')) {
    lines.push(clinicReferralLine(r.specialty ?? (es ? 'la clínica' : 'the clinic'), r.phone, language));
  }
  lines.push(
    es
      ? 'Nunca diga un diagnóstico, una medicina, una dosis, una cita ni un número que no esté arriba o en sus papeles.'
      : 'Never say a diagnosis, medicine, dose, appointment or phone number that is not above or on their papers.'
  );
  return lines.join('\n');
}
