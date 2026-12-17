export type PublicChatLanguage = 'en' | 'es' | 'zh';

export function normalizePublicChatLanguage(value?: string | null): PublicChatLanguage {
  if (value === 'es' || value === 'zh') {
    return value;
  }

  return 'en';
}

export function getPublicChatPromptBaseLanguage(
  language: PublicChatLanguage
): 'en' | 'es' {
  return language === 'es' ? 'es' : 'en';
}

export function getPublicChatDirectReplyInstruction(
  language: PublicChatLanguage
): string {
  switch (language) {
    case 'es':
      return 'Contesta la pregunta del paciente directamente. Mantén la respuesta corta, clara y segura. Haz como máximo una pregunta de seguimiento breve.';
    case 'zh':
      return 'Answer the patient directly in Simplified Chinese. Keep the reply short, clear, and safety-oriented. Ask at most one short follow-up question. Stay in Simplified Chinese unless the patient explicitly asks to switch languages.';
    case 'en':
    default:
      return 'Answer the patient directly. Keep the reply short, clear, and safety-oriented. Ask at most one short follow-up question.';
  }
}

export function getPublicChatResponseLanguageDirective(
  language: PublicChatLanguage
): string | null {
  if (language !== 'zh') {
    return null;
  }

  return 'Respond in Simplified Chinese. Use natural, patient-friendly wording that sounds clear when spoken aloud. Keep medication names and emergency instructions explicit.';
}
