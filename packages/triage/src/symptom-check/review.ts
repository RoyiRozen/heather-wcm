/**
 * The review document for Brock Daniels and Dr. Nadine Jawad: every table,
 * question and patient-facing line of the symptom check, rendered from the
 * data files (clinical/symptom_checks.v1.json + clinical/ed_chest_check.v1.json).
 * Pure and byte-identical per input; scripts/symptom-check/render-review.ts
 * writes docs/symptom-check/PATHWAY_FOR_REVIEW.md.
 */
import { describeCond } from './conditions';
import { questionsForChannel } from './decide';
import type { Bilingual, CompiledFamily, CompiledRow, SymptomCheckConfig, Tier } from './types';

const TIER_WORD: Record<Tier, string> = { red: 'RED', yellow: 'YELLOW', green: 'GREEN' };

const cell = (value: string) => value.replace(/\|/g, '/').replace(/\n/g, ' ');

function rowOutcome(row: CompiledRow): string {
  const others = row.allowedOutcomes.filter((t) => t !== row.outcome).map((t) => TIER_WORD[t]);
  let out = `**${TIER_WORD[row.outcome]}**`;
  if (row.proposedOutcome && row.proposedOutcome !== row.outcome) out += ` (proposed ${TIER_WORD[row.proposedOutcome]})`;
  if (others.length) out += `; may be set to ${others.join(' or ')}`;
  if (row.greenOnlyWhen) out += `; GREEN only when ${describeCond(row.greenOnlyWhen)}`;
  return out;
}

function whyText(config: SymptomCheckConfig, row: CompiledRow): string {
  return row.allowedOutcomes
    .map((t) => {
      const key = row.why[t];
      if (!key) return '';
      const text = key === '@floor' ? "the floor sign's own line (below)" : `"${config.whys[key]?.en ?? key}"`;
      return row.allowedOutcomes.length > 1 ? `${TIER_WORD[t]}: ${text}` : text;
    })
    .filter(Boolean)
    .join('<br>');
}

function familySection(config: SymptomCheckConfig, family: CompiledFamily): string[] {
  const out: string[] = [];
  out.push(`## ${family.name.en[0].toUpperCase()}${family.name.en.slice(1)} (${family.id})`, '');
  out.push(`Checked on: ${family.lanes.map((l) => (l === 'ed' ? 'ED lanes' : 'HF / CTP and every non-ED lane')).join(', ')}. If no row matches: **${TIER_WORD[family.defaultOutcome]}** ("${config.whys[family.defaultWhy].en}").`, '');
  out.push('### Floor: an immediate-911 sign in their words (RED, no questions)', '');
  out.push('A sign counts only when the turn mentions this symptom or a check of it is open ("dizzy" alone is not a floor sign), unless it is marked "on its own".', '');
  out.push('| Sign | Words | Counts | What Heather says first |', '|---|---|---|---|');
  for (const f of family.floor) {
    out.push(`| ${f.id} | ${cell(f.patterns.map((p) => `\`${p.source}\``).join(', '))} | ${f.standalone ? 'on its own' : `with ${family.name.en}`} | ${cell(f.why.en)} |`);
  }
  out.push('', 'Also every emergency today\'s nets catch (the rubric listener, the regex safety net) that is not a bare mention of a checked symptom.', '');

  out.push('### Decision table (top-down; the first row that holds decides)', '');
  out.push('| Rule | Row | Applies when | Situation | Outcome | Why (one sentence) | Sources |', '|---|---|---|---|---|---|---|');
  for (const group of family.groups) {
    for (const row of group.rows) {
      out.push(
        `| ${row.rule}${row.decision ? ` (${row.decision})` : ''} | ${row.id} | ${cell(describeCond(group.appliesWhen))} | ${cell(describeCond(row.when))} | ${cell(rowOutcome(row))} | ${cell(whyText(config, row))} | ${row.sources.join(', ')} |`
      );
    }
  }
  out.push('');

  out.push('### Questions (one per turn; skipped when no answer could change the outcome)', '');
  out.push('| Id | Fills | English | Spanish |', '|---|---|---|---|');
  for (const q of Object.values(family.questions)) {
    const tag = q.channels ? ` (${q.channels.join(', ')} only${q.firstText ? ', first text' : ''})` : q.screen ? ' (danger screen)' : '';
    out.push(`| ${q.id}${tag} | ${q.fills.join(', ')} | ${cell(q.text.en)} | ${cell(q.text.es)} |`);
  }
  out.push('');
  out.push('### Question order', '');
  for (const order of family.orders) {
    const when = order.when ? `When ${describeCond(order.when)}` : 'Otherwise';
    out.push(`- ${when}: phone ${order.questions.join(' > ')}; text ${questionsForChannel(family, order.questions, 'sms').join(' > ')}`);
  }
  out.push('');
  out.push('### Budgets and unfinished checks', '');
  out.push(`- Questions per check (re-asks not counted): phone ${family.budget.voice}, web ${family.budget.web}, text ${family.budget.sms}.`);
  for (const [channel, b] of Object.entries(family.onBudget)) {
    out.push(`- Budget reached (${channel}): ${b.rule} ${TIER_WORD[b.outcome]}${b.outcomeWhenScreenNotCleared ? ` (${TIER_WORD[b.outcomeWhenScreenNotCleared]} if the danger screen was not answered no)` : ''}.`);
  }
  const u = family.onUnresolved;
  out.push(`- No answer by text: ${u.firstAnswerMinutes} minutes for the first question, ${u.smsAnswerMinutes} for later ones. Escalation level: ${u.level}; ${u.levelAfterScreen} after the danger screen was answered no.`);
  out.push(`- Escalation prompt types: ${Object.entries(family.promptTypes).map(([lane, p]) => `${lane} RED ${p!.red}, YELLOW ${p!.yellow}`).join('; ')}.`);
  out.push('');
  out.push('### Lines', '');
  const line = (label: string, b: Bilingual) => out.push(`- ${label}: "${b.en}" / "${b.es}"`);
  line('Safety line (phone)', family.safetyLine.voice);
  line('Safety line (text)', family.safetyLine.sms);
  line('Unresolved text', family.unresolvedText.lead);
  for (const [lane, key] of Object.entries(family.unresolvedText.tail)) line(`Unresolved text ending (${lane})`, config.lines[key!]);
  out.push('');
  return out;
}

export function renderPathwayForReview(config: SymptomCheckConfig): string {
  const out: string[] = [];
  out.push('# Symptom check: the pathway for review', '');
  out.push(
    `Generated by \`npm run symptom-check:review\` from \`clinical/symptom_checks.v1.json\` (${config.version}) and \`clinical/ed_chest_check.v1.json\` (${config.chestVersion}). Do not edit by hand.`,
    '',
    `Status: draft, not clinically signed (reviewedBy null). Runs only on Royi's recorded decision: "${config.approvedBy}"`,
    '',
    `Languages that run: ${config.languages.join(', ')}. Every line below has a Spanish version; Spanish runs only once its rows are approved (D9).`,
    '',
    'How it works: a patient mentions a checked symptom; an immediate-911 sign is RED at once with no questions; otherwise Heather asks one fixed question per turn and the table below decides RED (911), YELLOW (same day) or GREEN (noted for the care team, with a safety line). If she cannot finish, it escalates anyway. Before identity is verified only the danger screen runs; GREEN is never given then.',
    '',
    '## Decisions for Brock and Nadine',
    ''
  );
  for (const d of config.decisions) {
    out.push(`- **${d.id}**${d.rows.length ? ` (rows ${d.rows.join(', ')})` : ''}: ${d.text}`);
  }
  out.push('', '## Settings', '');
  for (const [k, v] of Object.entries(config.settings)) out.push(`- ${k}: ${v}`);
  for (const [k, v] of Object.entries(config.thresholds)) out.push(`- threshold ${k}: ${v} minutes`);
  out.push('');
  for (const family of Object.values(config.families)) out.push(...familySection(config, family));
  out.push('## Shared lines', '');
  for (const [k, v] of Object.entries(config.lines)) out.push(`- ${k}: "${v.en}" / "${v.es}"`);
  out.push('', '## Sources', '');
  for (const s of config.sources) out.push(`- ${s.id}: ${s.ref}`);
  out.push('');
  return out.join('\n');
}
