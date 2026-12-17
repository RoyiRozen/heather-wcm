import type { PatientContext } from '../../../../packages/models/src/prompt-builder';
import type { PublicChatLanguage } from './chat-language';

export interface ChatHistoryMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ChatLanguage = PublicChatLanguage;

interface FollowupTopic {
  id: string;
  triggers: RegExp[];
  suggestions: Record<ChatLanguage, string[]>;
  patientContextBoost?: (patientContext?: PatientContext) => number;
}

const STARTER_QUESTIONS: Record<ChatLanguage, string[]> = {
  en: [
    'What changes should I tell my care team about today?',
    'My breathing or swelling changed. What should I do next?',
    'How can I manage salt and fluids day to day?',
    'How do I know when to call my care team or 911?',
  ],
  es: [
    '¿Qué cambios debo contarle hoy a mi equipo de atención?',
    'Mi respiración o mi hinchazón cambiaron. ¿Qué debo hacer ahora?',
    '¿Cómo puedo manejar la sal y los líquidos día a día?',
    '¿Cómo sé cuándo debo llamar a mi equipo o al 911?',
  ],
  zh: [
    '今天有哪些变化需要告诉护理团队？',
    '我的呼吸或肿胀变了，我下一步该怎么做？',
    '我平时应该怎样管理盐和液体摄入？',
    '我怎么判断该联系护理团队还是拨打 911？',
  ],
};

const TOPICS: FollowupTopic[] = [
  {
    id: 'symptoms',
    triggers: [
      /\b(shortness of breath|breathing|breathless|swelling|fatigue|tired|orthopnea|palpitations|dizz|faint|chest pain)\b/i,
      /\b(falta de aire|respirar|hinchaz|fatiga|cansad|mare|desmay|palpit|dolor de pecho)\b/i,
      /(气短|呼吸|喘不上气|胸闷|水肿|肿胀|疲劳|乏力|头晕|昏倒|心悸|胸痛)/,
    ],
    suggestions: {
      en: [
        'Which symptom changes should I watch most closely today?',
        'If my breathing gets worse tonight, what should I do first?',
        'How can I tell normal tiredness from a heart failure warning sign?',
      ],
      es: [
        '¿Qué cambios en los síntomas debo vigilar más de cerca hoy?',
        'Si mi respiración empeora esta noche, ¿qué debo hacer primero?',
        '¿Cómo sé si es cansancio normal o una señal de alerta de insuficiencia cardíaca?',
      ],
      zh: [
        '今天我最需要重点留意哪些症状变化？',
        '如果今晚呼吸变得更困难，我第一步该做什么？',
        '我怎么分辨普通疲劳和心衰警示症状？',
      ],
    },
  },
  {
    id: 'weight',
    triggers: [
      /\b(weight|pounds|lbs|scale|fluid gain|gained weight)\b/i,
      /\b(peso|balanza|báscula|libras|sub[ií] de peso)\b/i,
      /(体重|磅|称重|水分增加|体重上涨|突然增重)/,
    ],
    suggestions: {
      en: [
        'If my weight jumps up, what should I tell my care team?',
        'How should I weigh myself so the trend is useful?',
        'Besides weight, what symptoms should I pay attention to today?',
      ],
      es: [
        'Si mi peso sube, ¿qué debo contarle a mi equipo?',
        '¿Cómo debo pesarme para ver una tendencia útil?',
        'Además del peso, ¿qué síntomas debo vigilar hoy?',
      ],
      zh: [
        '如果体重突然上升，我应该告诉护理团队什么？',
        '我应该怎样称重，才能看出有用的趋势？',
        '除了体重之外，我今天还要留意哪些症状？',
      ],
    },
  },
  {
    id: 'medications',
    triggers: [
      /\b(medication|medicine|pill|dose|diuretic|lasix|entresto|water pill|missed dose|side effect)\b/i,
      /\b(medicamento|medicina|pastilla|dosis|diur[eé]tico|efecto secundario|olvid[eé] una dosis)\b/i,
      /(药物|用药|药|剂量|利尿剂|呋塞米|副作用|漏服|忘记吃药)/,
    ],
    suggestions: {
      en: [
        'What should I do if I miss a dose of my heart failure medicine?',
        'Which side effects should I report right away?',
        'When should I call before changing a medicine?',
      ],
      es: [
        '¿Qué debo hacer si olvido una dosis de mi medicina para la insuficiencia cardíaca?',
        '¿Qué efectos secundarios debo reportar de inmediato?',
        '¿Cuándo debo llamar antes de cambiar una medicina?',
      ],
      zh: [
        '如果我漏服了一次心衰药物，该怎么办？',
        '哪些副作用需要我马上报告？',
        '在更改药物之前，什么时候应该先打电话咨询？',
      ],
    },
    patientContextBoost: (patientContext) => (patientContext?.medications?.length ? 1 : 0),
  },
  {
    id: 'diet_fluids',
    triggers: [
      /\b(salt|sodium|fluid|water|drink|thirst|diet|food)\b/i,
      /\b(sal|sodio|l[ií]quidos|agua|tomar|sed|dieta|comida)\b/i,
      /(盐|钠|液体|水|喝水|口渴|饮食|食物)/,
    ],
    suggestions: {
      en: [
        'How much sodium and fluid should I aim for each day?',
        'What are practical ways to cut down on salt?',
        'Does feeling thirsty mean I should drink more fluid?',
      ],
      es: [
        '¿Cuánto sodio y líquido debo intentar consumir cada día?',
        '¿Qué maneras prácticas hay de bajar la sal?',
        'Si tengo sed, ¿significa que debo tomar más líquido?',
      ],
      zh: [
        '我每天应该把钠和液体摄入控制在什么范围？',
        '有哪些实用的方法可以减少盐分摄入？',
        '如果我觉得口渴，是不是表示应该喝更多水？',
      ],
    },
  },
  {
    id: 'care_team',
    triggers: [
      /\b(call|care team|doctor|nurse|911|emergency|er|urgent)\b/i,
      /\b(llamar|equipo de atenci[oó]n|doctor|m[eé]dico|enfermera|911|emergencia|urgencias)\b/i,
      /(打电话|护理团队|医生|护士|911|急诊|紧急|马上就医)/,
    ],
    suggestions: {
      en: [
        'When should I call my care team instead of waiting?',
        'What symptoms mean I need same-day help?',
        'What details should I have ready when I call?',
      ],
      es: [
        '¿Cuándo debo llamar a mi equipo de atención en vez de esperar?',
        '¿Qué síntomas significan que necesito ayuda el mismo día?',
        '¿Qué detalles debo tener listos cuando llame?',
      ],
      zh: [
        '什么时候我应该马上联系护理团队，而不是继续观察？',
        '哪些症状表示我需要当天就得到帮助？',
        '打电话时我应该提前准备哪些信息？',
      ],
    },
  },
  {
    id: 'monitoring',
    triggers: [
      /\b(blood pressure|bp|oxygen|pulse|monitor|track|log)\b/i,
      /\b(presi[oó]n|ox[ií]geno|pulso|monitore|registr|anot)\b/i,
      /(血压|血氧|氧气|脉搏|监测|记录|跟踪)/,
    ],
    suggestions: {
      en: [
        'Which numbers should I track every day?',
        'What should I write down for my care team?',
        'How often should I check blood pressure, oxygen, or pulse?',
      ],
      es: [
        '¿Qué números debo registrar todos los días?',
        '¿Qué debo anotar para mi equipo de atención?',
        '¿Con qué frecuencia debo revisar la presión, el oxígeno o el pulso?',
      ],
      zh: [
        '我每天应该记录哪些数值？',
        '为了告诉护理团队，我应该记下哪些内容？',
        '血压、血氧或脉搏应该多久测一次？',
      ],
    },
  },
];

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSuggestionRedundant(suggestion: string, historyText: string): boolean {
  const normalizedSuggestion = normalize(suggestion);
  if (!normalizedSuggestion) return true;
  if (historyText.includes(normalizedSuggestion)) return true;

  const keywords = normalizedSuggestion
    .split(' ')
    .filter((token) => token.length >= 4)
    .slice(0, 5);

  return keywords.length >= 2 && keywords.every((token) => historyText.includes(token));
}

export function getStarterFollowups(language: ChatLanguage): string[] {
  return [...STARTER_QUESTIONS[language]];
}

export function generateAnchoredFollowups(options: {
  language: ChatLanguage;
  history: ChatHistoryMessage[];
  patientContext?: PatientContext;
  limit?: number;
}): string[] {
  const { language, history, patientContext, limit = 4 } = options;
  const userAndAssistantHistory = history.filter((message) => message.role !== 'system');

  if (userAndAssistantHistory.length === 0) {
    return getStarterFollowups(language).slice(0, limit);
  }

  const recentMessages = userAndAssistantHistory.slice(-6);
  const weightedText = recentMessages
    .map((message) => {
      const prefix = message.role === 'user' ? `${message.content} ${message.content}` : message.content;
      return prefix;
    })
    .join('\n');
  const normalizedHistory = normalize(weightedText);

  const scoredTopics = TOPICS
    .map((topic) => {
      const triggerHits = topic.triggers.reduce((count, pattern) => {
        const matches = weightedText.match(pattern);
        return count + (matches ? matches.length : 0);
      }, 0);
      const patientBoost = topic.patientContextBoost?.(patientContext) ?? 0;
      return { topic, score: triggerHits + patientBoost };
    })
    .sort((left, right) => right.score - left.score);

  const followups: string[] = [];
  const seen = new Set<string>();

  for (const { topic, score } of scoredTopics) {
    if (score <= 0 && followups.length > 0) continue;

    for (const suggestion of topic.suggestions[language]) {
      const normalizedSuggestion = normalize(suggestion);
      if (!normalizedSuggestion || seen.has(normalizedSuggestion)) {
        continue;
      }
      if (isSuggestionRedundant(suggestion, normalizedHistory)) {
        continue;
      }

      seen.add(normalizedSuggestion);
      followups.push(suggestion);

      if (followups.length >= limit) {
        return followups;
      }
    }
  }

  if (followups.length < limit) {
    for (const starter of getStarterFollowups(language)) {
      const normalizedStarter = normalize(starter);
      if (!seen.has(normalizedStarter) && !isSuggestionRedundant(starter, normalizedHistory)) {
        seen.add(normalizedStarter);
        followups.push(starter);
      }

      if (followups.length >= limit) {
        break;
      }
    }
  }

  return followups.slice(0, limit);
}
