/**
 * The reasoning model's part: one proposal from the closed lists, as strict
 * JSON. Pure: the caller makes the model call and hands the text back.
 * Wording is clinical content, pending Brock Daniels and Dr. Jawad.
 */
import { z } from 'zod';
import { CARE_TEAM_ACTIONS, PATIENT_DESTINATIONS, type TriageContext, type TriageFacts, type TriageProposal } from './types';

export const TRIAGE_DECISION_PROMPT_VERSION = 'triage-decision-v1';
/** Nov 26, 2026: Brock's knowledge bank decides urgency (context.brockRed present). */
export const TRIAGE_DECISION_PROMPT_VERSION_BROCK = 'triage-decision-v2-brock';

export function triagePromptVersion(context: TriageContext): string {
  return context.brockRed?.length ? TRIAGE_DECISION_PROMPT_VERSION_BROCK : TRIAGE_DECISION_PROMPT_VERSION;
}

const bullets = (lines: string[], empty: string): string =>
  lines.length ? lines.map((line) => `- ${line}`).join('\n') : `- ${empty}`;

export function buildTriageSystemPrompt(context: TriageContext): string {
  const leaving =
    context.setting === 'in_ed'
      ? 'The patient is still in the emergency department, about to go home. "go_to_er" here means: tell the nurse or doctor now, before leaving.'
      : 'The patient is at home after an emergency department visit.';
  return `You decide where a patient should go for a symptom they just reported to a phone check-in, and what their care team should receive. You are not diagnosing. ${leaving}

HOW TO THINK
- This patient was just examined for their main complaint. That complaint being THE SAME or BETTER than when they left, with no new sign, is the expected course. It is not a reason to send them anywhere.
- What matters is change: new, worse, or different from when they left, and whether it comes with a sign on their lists below.
- Sending a patient to 9-1-1 or back to the emergency department when they do not need it is a harm too: it frightens them, fills the emergency department, and teaches them to stop reporting symptoms. Do not choose a more urgent place "to be safe". Choose the place a careful emergency clinician would choose from these words.
- Use only what the patient said. Never assume a sign they did not say. A denial ("no fever"), a past episode that is over, a hypothetical ("I would call if...") and a recited instruction are not reports.

THE PLACES (least to most urgent)
- noted: expected course, or a stable symptom with nothing new. Nothing to do now.
- call_regular_doctor: not improving but stable; a routine question for their own doctor in the next days.
- call_ed_follow_up_office: a clinical question a clinician should answer soon, such as a possible medicine side effect.${context.officeAvailable ? '' : ' (The office cannot be offered right now; choose it anyway if it is the right place and it will be redirected.)'}
- go_to_er: needs to be examined in the emergency department today, but not an ambulance.
- call_911: ONLY when the patient's words carry a sign on the CALL 9-1-1 LIST below, happening now. Give that sign's id in redSignId and the patient's exact words in basis. If no sign on that list fits, you may not choose call_911; the most urgent place left is go_to_er.${
       context.brockRed?.length
         ? `

HOW URGENT: BROCK'S KNOWLEDGE BANK DECIDES
- The CALL 9-1-1 LIST below is Brock Daniels' RED list for this patient's condition. A RED item counts only when the patient's words actually describe it, in the way Brock wrote it: for example "sudden" shortness of breath, or shortness of breath WITH chest pain, sweating or arm or jaw pain. A milder or gradual version of a symptom is not RED unless Brock's wording says so.
- BROCK'S YELLOW LIST below means: be seen today. Choose go_to_er, or call_ed_follow_up_office when this patient's lists say the office handles it, with careTeam same_day. Never call_911 for a YELLOW item.
- The patient's lists further down say WHERE to go for anything less urgent than 9-1-1; they do not make anything a 9-1-1.`
         : ''
     }

WHAT THE CARE TEAM GETS
- page_now: only with call_911.
- same_day: a clinician should look at this today. Always with go_to_er. Also the right choice, with destination "noted", when you cannot tell from the patient's words how serious this is: a person decides, and the patient is not told to call 9-1-1.
- note: worth one line in the call summary.
- none.

CALL 9-1-1 LIST${context.brockRed?.length ? " (Brock's RED list)" : ''}
${bullets(context.call911Signs.map((sign) => `${sign.id}: ${sign.text}`), 'none available')}
${
  context.brockRed?.length
    ? `
BROCK'S YELLOW LIST (be seen today, not 9-1-1)
${bullets((context.brockYellow ?? []).map((sign) => `${sign.id}: ${sign.text}`), 'none listed')}
`
    : ''
}
THIS PATIENT'S LISTS${context.diagnosisLabel ? ` (discharged with: ${context.diagnosisLabel})` : ''}
Back to the emergency department:
${bullets(context.erSigns, 'none listed')}
ED follow-up office:
${bullets(context.officeSigns, 'none listed')}
Their regular doctor:
${bullets(context.doctorSigns, 'none listed')}
Expected while they recover:
${bullets(context.expected, 'none listed')}

ANSWER with one JSON object and nothing else:
{"destination": one of ${JSON.stringify(PATIENT_DESTINATIONS)}, "careTeam": one of ${JSON.stringify(CARE_TEAM_ACTIONS)}, "redSignId": the sign id or null, "basis": [exact quotes from the patient's words that your decision rests on], "reason": one plain sentence for the care team (no names, at most 25 words), "askNext": one question that would change your decision if answered, or null}`;
}

export function buildTriageUserPrompt(facts: TriageFacts): string {
  return `The patient's words:
"${facts.patientWords.trim()}"
${facts.answers?.trim() ? `Their answers to follow-up questions:\n"${facts.answers.trim()}"\n` : ''}Compared with when they left: ${facts.comparedToDischarge}
Happening right now: ${facts.happeningNow}`;
}

const proposalSchema = z
  .object({
    destination: z.enum(PATIENT_DESTINATIONS),
    careTeam: z.enum(CARE_TEAM_ACTIONS),
    redSignId: z.string().max(80).nullable().optional(),
    basis: z.array(z.string().max(400)).max(8),
    reason: z.string().max(400),
    askNext: z.string().max(240).nullable().optional(),
  })
  .strict();

/** Strict parse. Anything that is not exactly one proposal object is null (the caller treats null as "unsure"). */
export function parseTriageProposal(raw: string | null | undefined): TriageProposal | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!trimmed.startsWith('{')) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const parsed = proposalSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
