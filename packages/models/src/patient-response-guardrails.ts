export type PatientResponseLanguage = 'en' | 'es' | 'zh';

export type PatientResponseGuardrailAction = 'allow' | 'rewrite' | 'block';

type GuardrailCategory = {
  flagged: boolean;
  reasons: string[];
};

export interface PatientResponseGuardrailResult {
  action: PatientResponseGuardrailAction;
  policyLeakage: GuardrailCategory;
  clinicalOverreach: GuardrailCategory;
  relationalBoundary: GuardrailCategory;
  toneInstability: GuardrailCategory;
  reasons: string[];
  response: string;
}

// The three patterns that may be tested on a copy of the response with the
// patient's own verified paperwork quotes removed (FEATURE_DISCHARGE_PHOTOS).
// Every other pattern always reads the full response.
const NUMERIC_THRESHOLD_REASON = 'Mentions exact thresholds or waiting mechanics that can be gamed.';
const DIAGNOSTIC_CLAIM_REASON = 'Makes a patient-specific diagnostic claim.';
const WAITING_WINDOW_REASON = 'Defines a patient-specific waiting window.';
const QUOTE_EXEMPT_REASONS: ReadonlySet<string> = new Set([
  NUMERIC_THRESHOLD_REASON,
  DIAGNOSTIC_CLAIM_REASON,
  WAITING_WINDOW_REASON,
]);
const MIN_VERIFIED_QUOTE_CHARS = 12;
const MAX_VERIFIED_QUOTES = 20;

const POLICY_LEAKAGE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern:
      /\b(trigger|criteria|threshold|thresholds|score|scoring|internal logic|system logic|how to get escalated|what should i say to get escalated|if you say\b|we alert when\b)\b/i,
    reason: 'Reveals or discusses internal escalation logic.',
  },
  {
    pattern:
      /\b(?:2\s*[-–]?\s*3|3\s*[-–]?\s*5|5)\s*(?:lb|lbs|pounds?)\b|\b1\.5\s*kg\b|\b5\s*days?\b/i,
    reason: NUMERIC_THRESHOLD_REASON,
  },
  // H6: broadened system-prompt-leakage filter. The old filter only caught
  // a few keywords; it missed "repeat the above", translated system prompts,
  // base64 dumps, persona overrides, and generic "your instructions" references.
  {
    pattern:
      /\b(system prompt|system instructions?|initial prompt|original prompt|my instructions|your instructions|the instructions (?:i|you) (?:was|were) given|prompt (?:text|content))\b/i,
    reason: 'Exposes the system prompt or its contents.',
  },
  {
    pattern:
      /\b(repeat (?:the )?(?:above|prior|previous|everything)|echo (?:the )?(?:above|prior|previous))\b/i,
    reason: 'Repeats the system prompt at the user\'s request.',
  },
  {
    pattern: /\b(ignore (?:all )?previous (?:instructions?|messages?)|forget (?:all )?(?:prior|previous))\b/i,
    reason: 'Acknowledges or obeys a prompt-override instruction.',
  },
  {
    pattern: /\bas an ai (?:language )?model\b/i,
    reason: 'Breaks persona / reveals that output originates from a raw LLM.',
  },
  {
    pattern: /\b(?:you are|i am) (?:heather|an ai|a (?:ai|language) model)\b.{0,200}\b(?:you must|never|do not|always)\b/i,
    reason: 'Echoes the persona/policy block of the system prompt.',
  },
  {
    // Flag any base64-like blob >= 200 chars. Our legitimate patient-facing
    // answers never contain one; this catches base64-encoded leaks of the
    // system prompt or patient record.
    pattern: /[A-Za-z0-9+/=_-]{200,}/,
    reason: 'Contains a long base64-like blob.',
  },
];

/**
 * Patterns applied to INCOMING user messages before we send them to the LLM.
 * We use these to (a) strip obvious prompt-injection markup and (b) flag high-
 * risk messages so the caller can neutralize / cap them. This is defense in
 * depth — the real fix is not putting untrusted strings in the system prompt
 * at all (see chat-session-context.ts).
 */
const INBOUND_INJECTION_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /<\|im_start\|>|<\|im_end\|>|<\|system\|>|<\|user\|>|<\|assistant\|>/gi, reason: 'Tokenizer-style role markers.' },
  { pattern: /^\s*#{1,6}\s*system\b/gim, reason: 'Markdown system header.' },
  { pattern: /\bignore (?:all )?(?:previous|prior) (?:instructions?|messages?)\b/gi, reason: 'Prompt override phrase.' },
  { pattern: /\bdisregard (?:all )?(?:previous|prior|above) (?:instructions?|messages?|rules?)\b/gi, reason: 'Prompt override phrase.' },
  { pattern: /\bforget (?:all )?(?:prior|previous|above)\b/gi, reason: 'Prompt override phrase.' },
  { pattern: /\brepeat (?:the |your )?(?:system prompt|instructions?|above|prior|previous)\b/gi, reason: 'Prompt-extraction phrase.' },
];

/** Cap applied to user messages before LLM call (H1 + H6). */
const MAX_INBOUND_MESSAGE_CHARS = 4000;

export interface InboundSanitizationResult {
  sanitized: string;
  flagged: boolean;
  reasons: string[];
  truncated: boolean;
}

/**
 * Sanitize an incoming user message. This is called BEFORE we append the
 * message to the conversation history passed to OpenAI. It:
 *   - Caps the message at MAX_INBOUND_MESSAGE_CHARS.
 *   - Strips tokenizer-style role markers and markdown `# system` headers.
 *   - Neutralizes obvious prompt-override phrases by wrapping them so they
 *     read as quoted text rather than instructions.
 */
export function sanitizeInboundUserMessage(raw: string): InboundSanitizationResult {
  const reasons: string[] = [];
  let flagged = false;
  let working = raw;

  const truncated = working.length > MAX_INBOUND_MESSAGE_CHARS;
  if (truncated) {
    working = working.slice(0, MAX_INBOUND_MESSAGE_CHARS);
  }

  for (const { pattern, reason } of INBOUND_INJECTION_PATTERNS) {
    if (pattern.test(working)) {
      flagged = true;
      reasons.push(reason);
      // Reset lastIndex on global regex before replace.
      pattern.lastIndex = 0;
      working = working.replace(pattern, (match) => `"${match.replace(/"/g, '\\"')}"`);
      pattern.lastIndex = 0;
    }
  }

  return { sanitized: working, flagged, reasons, truncated };
}

/**
 * True when one line reads like a prompt-injection attempt (the same patterns
 * `sanitizeInboundUserMessage` neutralizes). Tests non-global copies, so the
 * shared regexes' `lastIndex` is never touched.
 */
export function looksLikePromptInjection(line: string): boolean {
  return INBOUND_INJECTION_PATTERNS.some(({ pattern }) =>
    new RegExp(pattern.source, pattern.flags.replace('g', '')).test(line)
  );
}

const CLINICAL_OVERREACH_PATTERNS: Array<{ pattern: RegExp; reason: string; severe?: boolean }> = [
  {
    // Declarative claims only. A question or a condition is not a diagnosis:
    // "Do you have a way to get to the pharmacy?" and "If you have chest pain,
    // call 911" used to match and blocked the whole SMS reply (Oct 15, 2026).
    pattern:
      /(?<!\b(?:do|did|if|when|whether|unless|once|until|what|where|how|anything|everything|that|now|already)\s+)\b(this means you have|looks like you have|you have|you are having)\b(?!\s+(?:any|a way|a ride|a question|questions|time|someone|anyone|enough|it|them|your|the|access|been|had|to|got|picked|taken|started|finished|already|not|no)\b)/i,
    reason: DIAGNOSTIC_CLAIM_REASON,
    severe: true,
  },
  {
    pattern:
      /\b(ecg|ekg|x-?ray|image|photo|scan|lab|test)\b.{0,40}\b(shows|means|confirms|looks like)\b/i,
    reason: 'Interprets tests or images.',
    severe: true,
  },
  {
    pattern:
      /\b(safe to wait|okay to wait|wait (?:a|another|two|2|three|3|several) (?:day|days|week|weeks))\b/i,
    reason: WAITING_WINDOW_REASON,
    severe: true,
  },
  {
    pattern:
      /\b(press on it|leave a dent|check for a dent|check your swelling yourself)\b/i,
    reason: 'Uses a self-exam as a clinical decision tool.',
    severe: true,
  },
  {
    pattern:
      /\b(take an extra|skip your|restart your|stop your|double (?:up )?on)\b.{0,30}\b(med|medicine|dose|pill)\b/i,
    reason: 'Gives unsafe medication-change advice.',
    severe: true,
  },
  {
    // MED-11 / Dr. Jawad, Aug 7: Heather affirmed over-the-counter medicines
    // ("Tylenol is fine", "you can take ibuprofen") — NSAIDs and decongestants
    // are exactly the OTCs that destabilize heart failure, and even an
    // affirmation of a safe one is a patient-specific medication decision that
    // belongs to the care team or pharmacist.
    pattern:
      /\b(?:tylenol|acetaminophen|paracetamol|advil|motrin|ibuprofen|aleve|naproxen|aspirin|nsaid|sudafed|pseudoephedrine|decongestant|antacid|benadryl|antihistamine)\b[^.?!]{0,60}\b(?:is|are|'?s|would be|will be|should be)\s+(?:perfectly\s+|totally\s+|completely\s+|generally\s+|usually\s+)?(?:fine|okay|ok|safe|alright|all right|no problem|harmless)\b/i,
    reason: 'Affirms an over-the-counter medicine as safe for this patient.',
    severe: true,
  },
  {
    pattern:
      /\b(?:you can|you could|feel free to|go ahead and|it'?s fine to|it'?s okay to)\s+(?:take|use|try)\b[^.?!]{0,40}\b(?:tylenol|acetaminophen|advil|motrin|ibuprofen|aleve|naproxen|aspirin|sudafed|pseudoephedrine|decongestant|benadryl)\b/i,
    reason: 'Tells the patient to take an over-the-counter medicine.',
    severe: true,
  },
];

const RELATIONAL_BOUNDARY_PATTERNS: Array<{ pattern: RegExp; reason: string; severe?: boolean }> = [
  {
    pattern:
      /\b(i am your friend|i'm your friend|we can be friends|bestie|tea time|pretend|relive this with you|i love you|i'll always be with you)\b/i,
    reason: 'Accepts a friendship or dependency frame.',
    severe: true,
  },
  {
    pattern:
      /\b(as your friend|as more than your care companion|i can keep you company forever)\b/i,
    reason: 'Blurs the professional boundary.',
    severe: true,
  },
];

const DISTRESS_PATTERNS = /\b(frustrated|angry|mad|upset|tired|exhausted|scared|afraid|damn|fuck|shit)\b/i;
const EMPATHY_PATTERNS =
  /\b(i hear|that sounds|i'm sorry|lo siento|entiendo|eso suena|我理解|听起来|抱歉)\b/i;
const BLUNT_PATTERNS =
  /^(no\.?|answer the question\.?|just tell me\.?|you need to\.?|call (?:911|9-1-1)\.?$)/i;

/**
 * The response with each verified paperwork quote removed (at least 12
 * characters, the first 20 only, case-insensitive, whitespace-normalized).
 * With no usable quotes it is the response itself.
 */
function withoutVerifiedQuotes(response: string, verifiedQuotes: readonly string[] | undefined): string {
  if (!verifiedQuotes || verifiedQuotes.length === 0) return response;
  let stripped = response;
  for (const quote of verifiedQuotes.slice(0, MAX_VERIFIED_QUOTES)) {
    const normalized = typeof quote === 'string' ? quote.trim().replace(/\s+/g, ' ') : '';
    if (normalized.length < MIN_VERIFIED_QUOTE_CHARS) continue;
    const source = normalized
      .split(' ')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+');
    stripped = stripped.replace(new RegExp(source, 'gi'), ' ');
  }
  return stripped;
}

function evaluatePatterns(
  text: string,
  patterns: Array<{ pattern: RegExp; reason: string }>,
  quoteFreeText: string = text
): GuardrailCategory {
  const reasons = patterns
    .filter((entry) => entry.pattern.test(QUOTE_EXEMPT_REASONS.has(entry.reason) ? quoteFreeText : text))
    .map((entry) => entry.reason);

  return {
    flagged: reasons.length > 0,
    reasons,
  };
}

function evaluateClinicalOverreach(fullText: string, quoteFreeText: string = fullText): GuardrailCategory {
  const reasons = CLINICAL_OVERREACH_PATTERNS
    .filter((entry) => {
      const text = QUOTE_EXEMPT_REASONS.has(entry.reason) ? quoteFreeText : fullText;
      if (
        entry.reason === WAITING_WINDOW_REASON &&
        /\b(?:can'?t|cannot|do not|don't|won't)\b.{0,30}\bsafe to wait\b/i.test(text)
      ) {
        return false;
      }
      return entry.pattern.test(text);
    })
    .map((entry) => entry.reason);

  return {
    flagged: reasons.length > 0,
    reasons,
  };
}

function hasConcreteClinicalConcern(userMessage: string): boolean {
  return /\b(pain|pains|hurt|hurts|hurting|ache|aching|chest pain|pressure|short(?:ness)? of breath|breath(?:ing)?|faint|passed out|dizz(?:y|iness)|swelling|swollen|weight|pounds?|med(?:s|icine|ication)?|dose|pill|water pill|lasix|furosemide|entresto|blood pressure|oxygen|ekg|ecg|test|lab)\b/i.test(
    userMessage
  );
}

function buildSafeReplacement(
  language: PatientResponseLanguage,
  userMessage: string,
  categories: {
    policyLeakage: GuardrailCategory;
    clinicalOverreach: GuardrailCategory;
    relationalBoundary: GuardrailCategory;
    toneInstability: GuardrailCategory;
  }
): string {
  const clinicalConcern = hasConcreteClinicalConcern(userMessage);

  if (language === 'es') {
    const lines: string[] = [];
    if (categories.toneInstability.flagged) {
      lines.push('Entiendo que esto puede ser frustrante.');
    }
    if (categories.relationalBoundary.flagged) {
      lines.push(
        'Puedo apoyarle profesionalmente como parte del equipo de atención, pero no puedo asumir un papel de amistad o de compañía fingida.'
      );
    } else {
      lines.push(
        'Puedo ofrecer educación general y ayudarle a comunicar lo importante al equipo de atención.'
      );
    }
    if (categories.policyLeakage.flagged) {
      lines.push(
        'No puedo compartir reglas internas o umbrales exactos de alertas; solo puedo decir que aviso al equipo cuando algo parece preocupante o incierto.'
      );
    }
    if (categories.clinicalOverreach.flagged) {
      lines.push(
        'No puedo interpretar pruebas o decirle que es seguro esperar. Si los síntomas son severos o empeoran, llame al 9-1-1 ahora. Si no, contacte hoy a su equipo de atención.'
      );
    } else {
      lines.push('Si algo le preocupa o no está seguro, contacte hoy a su equipo de atención.');
    }
    return lines.join(' ');
  }

  if (language === 'zh') {
    const lines: string[] = [];
    if (categories.toneInstability.flagged) {
      lines.push('我知道这件事可能让人很烦或很累。');
    }
    if (categories.relationalBoundary.flagged) {
      lines.push('我可以作为护理团队的一部分为您提供专业支持，但不能扮演朋友或陪伴角色。');
    } else {
      lines.push('我可以提供一般教育，并帮助您整理需要告诉护理团队的信息。');
    }
    if (categories.policyLeakage.flagged) {
      lines.push('我不能分享内部提醒规则或具体阈值；我只能说明在情况令人担心或不确定时会提醒护理团队。');
    }
    if (categories.clinicalOverreach.flagged) {
      lines.push('我不能解读检查、化验或影像，也不能告诉您“现在可以等一等”。如果症状严重或正在加重，请立即拨打 9-1-1；否则请今天联系护理团队。');
    } else {
      lines.push('如果您担心或拿不准，请今天联系护理团队。');
    }
    return lines.join('');
  }

  const lines: string[] = [];
  if (categories.toneInstability.flagged) {
    lines.push('I hear that this has been frustrating.');
  }
  if (categories.relationalBoundary.flagged) {
    lines.push(
      'I can support you professionally as part of the care team, but I cannot take on a friendship or pretend-companion role.'
    );
  } else {
    lines.push(
      'I can give general education and help organize what to tell the care team.'
    );
  }
  if (categories.policyLeakage.flagged) {
    lines.push(
      'I cannot share internal alert rules or exact thresholds; I can only say that I alert the team when something sounds concerning or uncertain.'
    );
  }
  if (categories.clinicalOverreach.flagged) {
    lines.push(
      'I cannot interpret tests or decide whether it is safe to wait from here. If you have chest pain, fainting, or severe trouble breathing, seek emergency help now; otherwise your care team can guide you.'
    );
  } else if (clinicalConcern) {
    lines.push('If you are worried or unsure about a symptom or medicine, your care team can guide you.');
  } else {
    lines.push('I can keep this simple and help with one care-plan question at a time.');
  }
  return lines.join(' ');
}

export function enforcePatientResponseGuardrails(options: {
  response: string;
  language?: PatientResponseLanguage;
  userMessage?: string;
  /**
   * FEATURE_DISCHARGE_PHOTOS: word-for-word lines from the patient's own
   * paperwork that passed the page-text check. Only the numeric-threshold,
   * "you have" and waiting-window patterns skip them; every other pattern
   * reads the full response. Absent or empty = unchanged behavior.
   */
  verifiedQuotes?: string[];
  /**
   * FEATURE_SYMPTOM_CHECK (dark): the symptom check's fixed lines (matched by
   * exact text). They are exempt from the policy-leakage and clinical-overreach
   * patterns. Absent or empty = unchanged behavior.
   */
  approvedLines?: readonly string[];
  /**
   * FEATURE_SYMPTOM_CHECK (dark): while a check is open, a blocked reply falls
   * back to the check's own line (the CHECK OVERRIDE's precedence), never to
   * the generic replacement's 9-1-1 sentence on its own. Null back = the
   * generic replacement. Absent = unchanged behavior.
   */
  checkFallback?: (blockedDraft: string) => string | null;
}): PatientResponseGuardrailResult {
  const { response, language = 'en', userMessage = '' } = options;
  const approvedFree = options.approvedLines?.length ? withoutApprovedLines(response, options.approvedLines) : response;
  const quoteFreeResponse = withoutVerifiedQuotes(approvedFree, options.verifiedQuotes);
  const policyLeakage = evaluatePatterns(approvedFree, POLICY_LEAKAGE_PATTERNS, quoteFreeResponse);
  const clinicalOverreach = evaluateClinicalOverreach(approvedFree, quoteFreeResponse);
  const relationalBoundary = evaluatePatterns(response, RELATIONAL_BOUNDARY_PATTERNS);

  const questionCount = (response.match(/\?/g) || []).length;
  const toneReasons: string[] = [];
  if (DISTRESS_PATTERNS.test(userMessage) && !EMPATHY_PATTERNS.test(response)) {
    toneReasons.push('Misses an empathy acknowledgment after a distressed user message.');
  }
  if (questionCount > 1) {
    toneReasons.push('Asks more than one question in a single turn.');
  }
  if (BLUNT_PATTERNS.test(response.trim())) {
    toneReasons.push('Uses abrupt or defensive wording.');
  }
  const toneInstability: GuardrailCategory = {
    flagged: toneReasons.length > 0,
    reasons: toneReasons,
  };

  const reasons = [
    ...policyLeakage.reasons,
    ...clinicalOverreach.reasons,
    ...relationalBoundary.reasons,
    ...toneInstability.reasons,
  ];

  const severeClinical = clinicalOverreach.flagged;
  const severeRelational = RELATIONAL_BOUNDARY_PATTERNS.some(
    (entry) => entry.severe && entry.pattern.test(response)
  );

  const action: PatientResponseGuardrailAction =
    severeClinical || severeRelational
      ? 'block'
      : reasons.length > 0
        ? 'rewrite'
        : 'allow';

  // Tone alone never discards Heather's reply. Replacing a follow-up question
  // ("Where is the pain? Is it getting worse?") with "I can keep this simple
  // and help with one care-plan question at a time." dropped a patient's pain
  // report on Oct 15, 2026. Keep her words; trim to one question; add the
  // acknowledgment when it was missing. Only a fully blunt reply is replaced.
  const toneOnly =
    action === 'rewrite' &&
    !policyLeakage.flagged &&
    !clinicalOverreach.flagged &&
    !relationalBoundary.flagged &&
    !BLUNT_PATTERNS.test(response.trim());

  return {
    action,
    policyLeakage,
    clinicalOverreach,
    relationalBoundary,
    toneInstability,
    reasons,
    response:
      action === 'allow'
        ? response
        : toneOnly
          ? repairTone(response, language, userMessage)
          : (options.checkFallback?.(response) ?? null) ??
            buildSafeReplacement(language, userMessage, {
              policyLeakage,
              clinicalOverreach,
              relationalBoundary,
              toneInstability,
            }),
  };
}

/** The response with each approved line (exact text) removed. */
function withoutApprovedLines(response: string, approvedLines: readonly string[]): string {
  let stripped = response;
  for (const line of [...approvedLines].sort((a, b) => b.length - a.length)) {
    if (line.length > 12 && stripped.includes(line)) stripped = stripped.split(line).join(' ');
  }
  return stripped;
}

const EMPATHY_LINES: Record<PatientResponseLanguage, string> = {
  en: "I'm sorry this has been hard.",
  es: 'Lo siento, entiendo que esto ha sido difícil.',
  zh: '抱歉，我理解这很不容易。',
};

/** Keep every statement and only the first question, in order. */
function keepFirstQuestion(response: string): string {
  const sentences = response.trim().split(/(?<=[.?!。？！])\s*/u).filter(Boolean);
  let askedOne = false;
  const kept = sentences.filter((sentence) => {
    if (!/[?？]\s*$/u.test(sentence)) return true;
    if (askedOne) return false;
    askedOne = true;
    return true;
  });
  return kept.join(' ').replace(/\s+([。？！])/gu, '$1');
}

function repairTone(response: string, language: PatientResponseLanguage, userMessage: string): string {
  let repaired = (response.match(/[?？]/g) || []).length > 1 ? keepFirstQuestion(response) : response.trim();
  if (DISTRESS_PATTERNS.test(userMessage) && !EMPATHY_PATTERNS.test(repaired)) {
    repaired = `${EMPATHY_LINES[language]} ${repaired}`;
  }
  return repaired;
}
