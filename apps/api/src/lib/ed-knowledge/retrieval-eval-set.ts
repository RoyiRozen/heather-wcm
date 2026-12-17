/**
 * Labelled retrieval set for the ED knowledge bank: patient-style questions,
 * each with the entry text that answers it (a regex over the entry) or null
 * when nothing in the bank should answer it (a content gap). Synthetic.
 *
 * Used by scripts/ed-knowledge/retrieval-eval.ts to choose the embedding model
 * and threshold from data, and by the hybrid-search tests.
 */
import type { EdKbConditionId } from './types';

export interface RetrievalCase {
  condition: EdKbConditionId;
  question: string;
  /** Matches the text of at least one correct entry; null = should be a content gap. */
  expect: RegExp | null;
}

export const RETRIEVAL_CASES: RetrievalCase[] = [
  // Low-risk chest pain
  { condition: 'low_risk_chest_pain', question: 'How long will the soreness last?', expect: /several days to a couple of weeks|discomfort lasts/i },
  { condition: 'low_risk_chest_pain', question: 'What can I take for the pain?', expect: /acetaminophen|anti-inflammatory|pain reliever/i },
  { condition: 'low_risk_chest_pain', question: 'What foods should I stay away from if it is reflux?', expect: /smaller meals|spicy|citrus/i },
  { condition: 'low_risk_chest_pain', question: 'Can I go to the gym and lift weights?', expect: /heavy lifting|pushing, pulling/i },
  { condition: 'low_risk_chest_pain', question: 'Do I need to see a heart doctor?', expect: /cardiologist/i },
  { condition: 'low_risk_chest_pain', question: 'Is it okay if I have a cigarette?', expect: /smoke|nicotine/i },
  { condition: 'low_risk_chest_pain', question: 'Could the chest pain be from stress?', expect: /anxiety|panic|breathing/i },
  { condition: 'low_risk_chest_pain', question: 'Can I eat eggplant?', expect: null },
  { condition: 'low_risk_chest_pain', question: 'Can I still go to my niece\'s wedding?', expect: null },
  // Abdominal pain
  { condition: 'abdominal_pain', question: 'What can I eat today?', expect: /clear liquids|bland foods/i },
  { condition: 'abdominal_pain', question: 'Can I have my morning coffee?', expect: /caffeine/i },
  { condition: 'abdominal_pain', question: 'When should I see my regular doctor?', expect: /primary care doctor|follow up/i },
  { condition: 'abdominal_pain', question: 'How many days until the belly pain gets better?', expect: /1–3 days|less frequent and less intense/i },
  { condition: 'abdominal_pain', question: 'Can I take Advil for it?', expect: /aspirin or ibuprofen|pain medications/i },
  { condition: 'abdominal_pain', question: 'Should I just stay in bed?', expect: /rest and monitor/i },
  { condition: 'abdominal_pain', question: 'Can I go swimming?', expect: null },
  { condition: 'abdominal_pain', question: 'Is it okay to fly to Chicago on Friday?', expect: null },
  // UTI
  { condition: 'uti', question: 'When will the burning stop?', expect: /24–48 hours|burning and urgency/i },
  { condition: 'uti', question: 'Why is my pee bright orange?', expect: /bright orange/i },
  { condition: 'uti', question: 'How much should I be drinking?', expect: /plenty of water|drink/i },
  { condition: 'uti', question: 'Is it okay to have a glass of wine?', expect: /alcohol/i },
  { condition: 'uti', question: 'What can I do for the pain down there?', expect: /heating pad|acetaminophen/i },
  { condition: 'uti', question: 'Should I try to hold it in?', expect: /urinate frequently|do not hold/i },
  { condition: 'uti', question: 'Can I have sex this week?', expect: null },
  { condition: 'uti', question: 'Can I dye my hair?', expect: null },
  // Cellulitis
  { condition: 'cellulitis', question: 'How long until the redness goes away?', expect: /7–10 days|day 10|24–48 hours|feel better within/i },
  { condition: 'cellulitis', question: 'Should I keep my leg up?', expect: /elevate/i },
  { condition: 'cellulitis', question: 'Why did they draw on my leg with a pen?', expect: /mark the border|redness with a pen/i },
  { condition: 'cellulitis', question: 'Can I put lotion on my skin?', expect: /moisturized/i },
  { condition: 'cellulitis', question: 'It itches, can I scratch it?', expect: /scratch/i },
  { condition: 'cellulitis', question: 'Will this infection come back?', expect: /recurrence|comes back/i },
  { condition: 'cellulitis', question: 'Can I go to my yoga class?', expect: null },
  { condition: 'cellulitis', question: 'Can I paint my toenails?', expect: null },
  // Pneumonia
  { condition: 'pneumonia', question: 'When will I stop coughing?', expect: /cough/i },
  { condition: 'pneumonia', question: 'When will my fever go away?', expect: /fever should/i },
  { condition: 'pneumonia', question: 'Can I go back to work tomorrow?', expect: /time off work|extra rest/i },
  { condition: 'pneumonia', question: 'Does a humidifier help?', expect: /humidifier/i },
  { condition: 'pneumonia', question: 'How long until I feel like myself again?', expect: /3–6 months|weeks|energy/i },
  { condition: 'pneumonia', question: 'Is it okay to smoke?', expect: /smok/i },
  { condition: 'pneumonia', question: 'Can I fly next week?', expect: null },
  { condition: 'pneumonia', question: 'Can I go to the beach this weekend?', expect: null },
  // ED pilot program, Oct 16, 2026 session (PLAN 6.6.12). Labels only; no model run.
  // The AZO urine color question was answered correctly on Oct 16 and must stay answered.
  { condition: 'uti', question: 'Is it normal that my urine turned orange since I started the AZO?', expect: /bright orange|turn your urine/i },
  // F4: both signs are on Dele's abdominal paperwork, not in the bank. The papers
  // answer it (paper-warnings.ts); the bank alone has nothing, so a gap here.
  { condition: 'abdominal_pain', question: 'What if I have, like, vaginal bleeding or pain with urination?', expect: null },
  // D10: Poison Control vs the ED is a rule in the prompt, not a bank entry.
  { condition: 'abdominal_pain', question: 'Can I just go to the ED instead of calling Poison Control?', expect: null },
  // D7: home medicines continue; the bank's chest-pain home care says so.
  { condition: 'low_risk_chest_pain', question: 'Should I keep taking my blood pressure pill?', expect: /regular medications|blood pressure/i },
  // D6: a navigator is explained only from the papers (an order on them), never the bank.
  { condition: 'abdominal_pain', question: "What's a patient navigator?", expect: null },
];
