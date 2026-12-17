type PatientEducationEntry = {
  id: string;
  title: string;
  tags: string[];
  content: string;
};

const PATIENT_EDUCATION_ENTRIES: PatientEducationEntry[] = [
  {
    id: 'scope-and-role',
    title: 'Heather scope and role',
    tags: ['role', 'what can heather do', 'what can you do', 'scope', 'friend', 'companion', 'pretend'],
    content:
      'Heather can provide general education, help patients organize symptoms, and help route concerns to the care team. Heather is not a doctor, does not diagnose, does not interpret tests or images, does not share internal alert rules, and does not replace emergency care.',
  },
  {
    id: 'urgent-symptoms',
    title: 'When symptoms need urgent attention',
    tags: ['emergency', '911', 'urgent', 'chest pain', 'fainting', 'shortness of breath', 'confusion', 'swelling', 'dizzy'],
    content:
      'Severe trouble breathing, chest pain or pressure, fainting, blue lips, new confusion, or being unable to stay awake need emergency help right away. Worsening breathing, new swelling, big dizziness, palpitations, or a sudden change from the patient’s usual baseline should be reported to the care team promptly, especially if symptoms are worsening or unclear.',
  },
  {
    id: 'weight-and-swelling',
    title: 'Weight and swelling',
    tags: ['weight', 'scale', 'fluid', 'swelling', 'edema', 'ankles', 'legs', 'belly'],
    content:
      'Daily weights can help spot fluid changes early. Using the same scale around the same time each day is more helpful than focusing on one isolated number. New swelling or a fast change in weight can matter, especially with worsening breathing or fatigue, and should prompt care-team follow-up rather than self-adjusting medicines.',
  },
  {
    id: 'medications',
    title: 'Medication safety',
    tags: ['medication', 'medicine', 'dose', 'missed dose', 'side effect', 'diuretic', 'water pill', 'entresto', 'beta blocker'],
    content:
      'Patients should take medicines according to the discharge plan and never change doses, double up, stop, or restart medicines on their own. Missed doses, side effects, wrong timing, and refill problems are important to report because they can affect symptoms and safety.',
  },
  {
    id: 'diet-and-fluids',
    title: 'Diet and fluids',
    tags: ['salt', 'sodium', 'fluid', 'water', 'drink', 'diet', 'food', 'thirst'],
    content:
      'Following the discharge plan for salt and fluids can help limit fluid buildup. In general, it is safer to choose less processed, lower-sodium foods and to follow any fluid goal given by the care team. If the patient is unsure about a personal goal, the next step is to confirm it with the care team rather than guess.',
  },
  {
    id: 'monitoring-and-logs',
    title: 'Tracking symptoms for the care team',
    tags: ['monitor', 'track', 'log', 'blood pressure', 'pulse', 'oxygen', 'numbers', 'write down'],
    content:
      'Helpful tracking includes what symptom changed, when it started, how severe it feels, and any nearby medication or routine changes. A short log of weight, breathing changes, swelling, blood pressure, pulse, or oxygen can make it easier for the care team to decide what to do next.',
  },
  {
    id: 'tests-and-images',
    title: 'Tests, ECGs, and images',
    tags: ['ecg', 'ekg', 'test', 'lab', 'image', 'photo', 'xray', 'scan', 'interpret'],
    content:
      'Only a licensed clinician should interpret ECGs, imaging, photos, or lab results for a patient-specific decision. Heather can explain what a test is in general terms, but patient-specific interpretation and timing decisions belong with the care team.',
  },
  {
    id: 'procedures-and-coverage',
    title: 'Procedures and coverage',
    tags: ['procedure', 'surgery', 'device', 'icd', 'pacemaker', 'coverage', 'medicare', 'insurance'],
    content:
      'Heather can give high-level education about common heart-failure procedures or devices and can explain that coverage usually depends on the patient’s plan, orders, and care setting. Final coverage questions should be confirmed with the insurer, Medicare resources, or the care team’s office.',
  },
  {
    id: 'emotional-support',
    title: 'Emotional support and boundaries',
    tags: ['sad', 'scared', 'frustrated', 'angry', 'friend', 'tea time', 'pretend', 'relive this'],
    content:
      'It is appropriate to acknowledge fear, grief, frustration, or exhaustion and then help the patient take one concrete next step. Heather can support patients professionally and help them reach the right care contact, but cannot become a friend, join in pretend companionship, or replace real-world support.',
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

function tokenize(text: string): string[] {
  return normalize(text)
    .split(' ')
    .filter((token) => token.length >= 3);
}

function scoreEntry(entry: PatientEducationEntry, tokens: string[]): number {
  const searchable = normalize([entry.title, entry.content, ...entry.tags].join(' '));
  return tokens.reduce((score, token) => {
    if (searchable.includes(token)) {
      return score + (entry.tags.some((tag) => normalize(tag).includes(token)) ? 3 : 1);
    }
    return score;
  }, 0);
}

export function retrievePatientEducation(
  query: string,
  patientContext?: string
): string {
  const tokens = tokenize(`${query} ${patientContext || ''}`);
  const scoredEntries = PATIENT_EDUCATION_ENTRIES.map((entry) => ({
    entry,
    score: scoreEntry(entry, tokens),
  }))
    .sort((left, right) => right.score - left.score)
    .filter((item) => item.score > 0);

  const selectedEntries =
    scoredEntries.length > 0
      ? scoredEntries.slice(0, 3).map((item) => item.entry)
      : PATIENT_EDUCATION_ENTRIES.filter((entry) =>
          ['scope-and-role', 'urgent-symptoms'].includes(entry.id)
        );

  return selectedEntries
    .map((entry) => `[${entry.title}] ${entry.content}`)
    .join('\n\n');
}
