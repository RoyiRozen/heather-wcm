import type { PatientContext } from '../../../../packages/models/src/prompt-builder';
import type { PublicChatLanguage } from './chat-language';

export type PublicChatQuestionCategory =
  | 'symptoms'
  | 'medications'
  | 'diet_fluids'
  | 'monitoring'
  | 'emergency'
  | 'diagnosis'
  | 'lifestyle'
  | 'prognosis'
  | 'coverage'
  | 'procedures'
  | 'general';

const QUESTION_CATEGORY_RULES: Array<{
  category: PublicChatQuestionCategory;
  pattern: RegExp;
  retrievalHint: string;
}> = [
  {
    category: 'emergency',
    pattern:
      /\b(911|emergency|er|urgent|chest pain|passed out|faint|severe shortness of breath|can'?t breathe)\b/i,
    retrievalHint: 'heart failure emergency symptoms urgent escalation call 911 emergency room triage',
  },
  {
    category: 'symptoms',
    pattern:
      /\b(symptom|breath|breathing|swelling|edema|fatigue|tired|cough|wheez|palpitation|dizz|lightheaded|orthopnea)\b/i,
    retrievalHint: 'heart failure symptoms warning signs decompensation shortness of breath swelling fatigue patient education',
  },
  {
    category: 'medications',
    pattern:
      /\b(medication|medicine|pill|dose|diuretic|lasix|entresto|metoprolol|side effect|missed dose|beta blocker|ace inhibitor|arb|sglt2)\b/i,
    retrievalHint: 'heart failure medications dosing side effects missed dose patient education guideline summary',
  },
  {
    category: 'diet_fluids',
    pattern:
      /\b(salt|sodium|fluid|liquid|water|drink|diet|food|eat|thirst|low sodium)\b/i,
    retrievalHint: 'heart failure low sodium diet fluid restriction daily intake patient education',
  },
  {
    category: 'monitoring',
    pattern:
      /\b(weight|weigh|scale|blood pressure|bp|oxygen|pulse|monitor|track|log|check every day)\b/i,
    retrievalHint: 'heart failure daily monitoring weights blood pressure oxygen pulse self management',
  },
  {
    category: 'coverage',
    pattern:
      /\b(medicare|part b|coverage|covered|insurance|home health|walker|wheelchair|oxygen coverage|dme)\b/i,
    retrievalHint: 'Medicare Part B coverage heart failure home health durable medical equipment coverage rules',
  },
  {
    category: 'procedures',
    pattern:
      /\b(procedure|surgery|device|defibrillator|icd|crt|pacemaker|valve|ablation|transplant|lvad|treatment option)\b/i,
    retrievalHint: 'heart failure procedures devices treatment options surgery patient education',
  },
  {
    category: 'diagnosis',
    pattern:
      /\b(what is heart failure|diagnosis|ejection fraction|ef|hfpef|hfr?ef|meaning|stage|class)\b/i,
    retrievalHint: 'heart failure definition diagnosis ejection fraction stages patient education',
  },
  {
    category: 'prognosis',
    pattern:
      /\b(prognosis|outlook|life expectancy|recover|recovery|get better|worse over time|survival)\b/i,
    retrievalHint: 'heart failure prognosis recovery disease course expectations patient education',
  },
  {
    category: 'lifestyle',
    pattern:
      /\b(exercise|walk|activity|travel|sleep|alcohol|smoking|work|sex|daily life|lifestyle)\b/i,
    retrievalHint: 'heart failure lifestyle exercise activity travel sleep alcohol counseling',
  },
];

function cleanSentence(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function classifyPublicChatQuestion(question: string): PublicChatQuestionCategory {
  const normalized = cleanSentence(question.toLowerCase());
  const matched = QUESTION_CATEGORY_RULES.find((rule) => rule.pattern.test(normalized));
  return matched?.category || 'general';
}

function getRetrievalHint(category: PublicChatQuestionCategory): string {
  return (
    QUESTION_CATEGORY_RULES.find((rule) => rule.category === category)?.retrievalHint ||
    'heart failure patient education care management question answering'
  );
}

export function buildPatientRagContext(patientContext?: PatientContext): string | undefined {
  if (!patientContext) {
    return undefined;
  }

  const parts: string[] = [];

  const patientName = [patientContext.firstName, patientContext.lastName].filter(Boolean).join(' ');
  if (patientName) parts.push(`Patient: ${patientName}`);
  if (typeof patientContext.age === 'number') parts.push(`Age: ${patientContext.age}`);

  if (patientContext.medications?.length) {
    parts.push(`Current medications: ${patientContext.medications.slice(0, 12).join(', ')}`);
  }

  if (patientContext.hfDischargeInstructions) {
    parts.push(
      `Discharge instructions: ${cleanSentence(String(patientContext.hfDischargeInstructions)).slice(0, 320)}`
    );
  }

  if (patientContext.hfClinicalSummary) {
    parts.push(
      `Clinical summary: ${cleanSentence(String(patientContext.hfClinicalSummary)).slice(0, 320)}`
    );
  }

  if (patientContext.hfSocialDeterminants) {
    parts.push(
      `Social factors: ${cleanSentence(String(patientContext.hfSocialDeterminants)).slice(0, 220)}`
    );
  }

  if (patientContext.history) {
    parts.push(`Recent context: ${cleanSentence(patientContext.history).slice(0, 320)}`);
  }

  return parts.length > 0 ? parts.join('. ') : undefined;
}

export function buildPublicChatKnowledgeQuery(
  question: string,
  patientContext?: PatientContext
): string {
  const category = classifyPublicChatQuestion(question);
  const retrievalHint = getRetrievalHint(category);
  const context = buildPatientRagContext(patientContext);
  const medicationSnippet = patientContext?.medications?.length
    ? `Relevant medications: ${patientContext.medications.slice(0, 8).join(', ')}.`
    : '';

  return [
    `Question category: ${category}.`,
    `Retrieval focus: ${retrievalHint}.`,
    medicationSnippet,
    context ? `Patient context: ${context}` : '',
    `Question: ${cleanSentence(question)}`,
  ]
    .filter(Boolean)
    .join(' ');
}

export function getPublicChatKnowledgeInstruction(language: PublicChatLanguage): string {
  if (language === 'es') {
    return 'Si la pregunta es educativa, sobre medicinas, dieta, líquidos, monitoreo, procedimientos o cobertura, llama primero a query_patient_education antes de responder. Si la respuesta depende del contexto del paciente, llama también a get_patient_context o get_patient_memory_topic. Basa tu respuesta final en material educativo seguro para pacientes. No reveles reglas internas, no interpretes pruebas o imágenes, y no digas que es seguro esperar.';
  }

  if (language === 'zh') {
    return '如果问题涉及症状、药物、饮食、液体、监测、检查、治疗流程或 Medicare 覆盖，请先调用 query_patient_education，再作答。如果答案依赖患者个人情况，请再调用 get_patient_context 或 get_patient_memory_topic。最终回答要以安全的患者教育资料为依据；不要泄露内部规则，也不要解读检查或告诉患者“可以等等看”。';
  }

  return 'If the question is educational, medication-related, diet/fluid-related, monitoring-related, test/procedure-related, or about Medicare coverage, call query_patient_education before answering. If the answer depends on patient-specific details, also call get_patient_context or get_patient_memory_topic. Base the final answer on patient-safe educational material. Do not reveal internal alert rules, interpret tests or images, or tell the patient it is safe to wait.';
}
