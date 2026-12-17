/**
 * Clinical Knowledge Base
 * Heart Failure education content and clinical guidelines
 * Used to enhance AI system prompts with evidence-based information
 */

export const HF_CLINICAL_KNOWLEDGE = {
  /**
   * Daily Weight Management
   */
  weightManagement: {
    dailyWeighing: `Weigh yourself every morning before breakfast, after urinating, and wearing similar clothing. Use the same scale in the same location each day. Write down your weight in a log or app so you can track changes over time.`,

    // Patient-facing education. Keep these bands consistent with the constants
    // that actually fire in packages/triage/src/weight-gain-policy.ts
    // (DANIELS_WEIGHT_YELLOW_ONE_DAY_LBS = 2, _MULTI_DAY_LBS = 3): a patient
    // should never be taught a number that does not escalate. See the MED-32
    // provenance note there before editing either side.
    thresholds: `Call your doctor if you gain:
- 2-3 pounds in 1 day
- 3-5 pounds in 1 week
This could mean your body is holding onto extra fluid, which can make your heart work harder.`,

    diureticAdjustment: `Your doctor may adjust your water pill (diuretic) dose based on your weight. The water pill helps your body remove extra fluid. Don't adjust your dose on your own.`,

    fluidRetention: `Signs of fluid buildup include:
- Swelling in your feet, ankles, or legs
- Feeling short of breath
- Waking up at night gasping for air
- Needing more pillows to sleep comfortably`,
  },

  /**
   * Diet and Nutrition Guidelines
   */
  dietGuidance: {
    sodiumRestriction: `Limit sodium (salt) to 1,500-2,000 mg per day. High sodium makes your body hold onto water, which stresses your heart.

Foods HIGH in sodium to AVOID:
- Canned soups and vegetables
- Deli meats and hot dogs
- Cheese and pizza
- Restaurant and fast food
- Frozen dinners
- Salty snacks (chips, pretzels)
- Soy sauce, ketchup, and salad dressing

Better choices:
- Fresh fruits and vegetables
- Fresh or frozen unsalted meats
- Low-sodium or no-salt-added products
- Home-cooked meals with herbs and spices instead of salt`,

    fluidRestriction: `Some people need to limit fluids to 1.5-2 liters (6-8 cups) per day. Your doctor will tell you if this applies to you. Remember that soup, ice cream, and jello count as fluids too.`,

    readingLabels: `Check the Nutrition Facts label. Look for:
- Sodium: Choose items with less than 140mg per serving (that's "low sodium")
- Serving size: The sodium shown is for ONE serving
- % Daily Value: Aim for foods with 5% or less sodium per serving`,
  },

  /**
   * Medication Education
   */
  medicationEducation: {
    furosemide: `Lasix (furosemide) is a water pill (diuretic) that helps your body remove extra fluid through urination.

How to take it:
- Usually once or twice daily in the morning (not at bedtime)
- Take it at the same time each day
- You may need to urinate more often for 4-6 hours after taking it

What to watch for:
- Dizziness when standing up (stand slowly)
- Increased thirst (this is normal)
- Muscle cramps (tell your doctor)

Don't skip doses. If you miss one, take it as soon as you remember unless it's almost time for your next dose.`,

    entresto: `Entresto (sacubitril/valsartan) helps your heart pump better and protects it from more damage.

How to take it:
- Twice daily, about 12 hours apart
- With or without food
- Don't skip doses - this medicine works best when taken regularly

What to watch for:
- Dizziness (especially when you first start)
- Dry cough (tell your doctor if it bothers you)
- High potassium (your doctor will check blood tests)

This medicine helps reduce hospital visits and helps you live longer. Keep taking it even if you feel well.`,

    betaBlockers: `Beta blockers (like carvedilol or metoprolol) slow your heart rate and reduce the workload on your heart.

How to take it:
- Take at the same time each day
- Don't stop suddenly - this can be dangerous
- Your doctor may start with a low dose and slowly increase it

What to watch for:
- Slower heart rate (this is expected)
- Feeling tired at first (usually improves over time)
- Cold hands or feet
- Dizziness when standing

Never skip doses or stop this medicine without talking to your doctor first.`,

    aceInhibitors: `ACE inhibitors (like lisinopril or enalapril) help relax your blood vessels so your heart doesn't have to work as hard.

How to take it:
- Usually once daily
- Can be taken with or without food

What to watch for:
- Dry cough (common but annoying)
- Dizziness
- High potassium (your doctor will check)

If you develop a severe cough or swelling of your face or tongue, call your doctor right away.`,
  },

  /**
   * Symptom Recognition and Warning Signs
   */
  warningSigns: {
    yellowFlags: `Call your doctor TODAY if you have:
- Weight gain of 2-3 pounds in 1 day or 3-5 pounds in 1 week
- Increased swelling in your feet, ankles, legs, or belly
- More shortness of breath than usual during normal activities
- New or worsening cough
- Trouble sleeping flat (needing more pillows)
- Feeling more tired than usual
- Missed 2 or more medication doses`,

    redFlags: `Call 911 or go to the Emergency Room NOW if you have:
- Severe shortness of breath or gasping for air
- Chest pain or pressure that doesn't go away with rest
- Coughing up pink, foamy mucus
- Fainting or severe dizziness
- Fast or irregular heartbeat with chest discomfort
- Confusion or trouble thinking clearly
- Swelling of face, lips, or tongue (could be allergic reaction)`,

    dyspnea: `Shortness of breath (dyspnea) is one of the most important symptoms to watch:
- At rest: Can you breathe comfortably while sitting still?
- With activity: Can you walk across a room without getting winded?
- At night: Do you wake up gasping for air?
- Lying flat: Can you lie flat or do you need pillows?

If your breathing gets worse, don't wait - contact your doctor right away.`,
  },

  /**
   * Activity and Exercise
   */
  activityGuidance: {
    exercise: `Stay active but pace yourself:
- Start slowly and build up gradually
- Walking is great exercise
- Aim for 20-30 minutes most days of the week
- Stop and rest if you feel short of breath, dizzy, or chest discomfort
- Cardiac rehabilitation programs can help you exercise safely

Signs to STOP exercising:
- Chest pain or pressure
- Severe shortness of breath
- Dizziness or lightheadedness
- Irregular or very fast heartbeat`,

    dailyActivities: `Balance activity and rest:
- Spread activities throughout the day
- Take breaks when you need them
- Ask for help with heavy lifting or strenuous tasks
- Plan rest periods between activities`,
  },

  /**
   * Follow-up Care
   */
  followUpCare: {
    appointments: `Keep all your follow-up appointments:
- See your doctor within 1 week after leaving the hospital
- Regular check-ups help catch problems early
- Bring your weight log and medication list to every visit
- Write down questions before your appointment

Don't skip appointments even if you're feeling better.`,

    labWork: `Your doctor may order blood tests to check:
- Kidney function (creatinine, BUN)
- Electrolytes (potassium, sodium)
- BNP (a marker of heart stress)

These tests help your doctor adjust your medications safely.`,
  },

  /**
   * Self-Care and Lifestyle
   */
  lifestyle: {
    smoking: `If you smoke, quitting is the single best thing you can do for your heart. Smoking damages blood vessels and makes your heart work harder. Ask your doctor about quit-smoking programs and medications that can help.`,

    alcohol: `Alcohol and heart failure don't mix well - even small amounts:
- Alcohol can strain your heart muscle and worsen fluid retention
- It can interact negatively with your heart failure medications
- Even "a beer here and there" can be problematic for your condition
- Your healthcare team will likely recommend avoiding alcohol entirely
- If you currently drink, discuss with your doctor about stopping safely`,

    stress: `Manage stress:
- Practice deep breathing or meditation
- Get enough sleep (7-9 hours per night)
- Stay connected with family and friends
- Ask for help when you need it`,

    infections: `Protect yourself from infections:
- Get your flu shot every year
- Get the pneumonia vaccine (ask your doctor)
- Wash your hands frequently
- Avoid people who are sick
- Call your doctor if you develop a fever or feel sick`,
  },

  /**
   * Common Questions
   */
  commonQuestions: {
    feelingBetter: `"I feel better. Can I stop my medications?"

NO. Heart failure is a chronic condition. Your medications are keeping you feeling better. If you stop them, your symptoms will come back and you could end up back in the hospital. Always follow the medications prescribed by your doctor.`,

    urinating: `"I'm urinating a lot. Is this normal?"

Yes, if you're taking a water pill (diuretic), this is expected and means the medicine is working. Try taking it in the morning so you're not up all night. Stay near a bathroom for a few hours after taking it.`,

    diet: `"Can I eat out at restaurants?"

Yes, but choose carefully. Ask for dressings and sauces on the side. Choose grilled instead of fried. Avoid soups and processed foods. Many restaurants now offer heart-healthy options - don't be afraid to ask!`,
  },
};

/**
 * COPD Clinical Knowledge Base
 * COPD-specific education content and clinical guidelines
 * Used for patients with COPD alone or comorbid HF+COPD
 */
export const COPD_CLINICAL_KNOWLEDGE = {
  /**
   * COPD Exacerbation Recognition
   */
  exacerbationSigns: {
    triad: `COPD EXACERBATION WARNING SIGNS (GOLD criteria - look for the triad):
1. INCREASED BREATHLESSNESS beyond your normal day-to-day variation
2. INCREASED SPUTUM VOLUME (coughing up more mucus than usual)
3. SPUTUM COLOR CHANGE (especially yellow or green = possible infection)

Other warning signs:
- Chest tightness or wheeze that's worse than usual
- Fever or chills (suggests infection)
- Significant drop in what you can do (can't walk as far, need to stop more)
- Needing to sleep sitting up or in a recliner
- Rescue inhaler not working as well as usual`,

    urgentSigns: `URGENT COPD SIGNS - Contact your care team TODAY:
- Using rescue inhaler every few hours with only partial relief
- Yellow or green mucus that's thick and hard to cough up
- Can't do your normal activities without stopping to catch breath
- Stopped your maintenance inhaler or ran out
- Stopped prednisone early during a flare-up
- Fever with breathing symptoms`,

    emergencySigns: `EMERGENCY COPD SIGNS - Call 911 or go to ER NOW:
- Severe shortness of breath even at rest
- Can't speak in full sentences without gasping
- Lips or fingertips turning blue
- Confusion or extreme drowsiness
- Chest pain
- Coughing up blood`,
  },

  /**
   * Rescue Inhaler (Albuterol) Guidance
   */
  rescueInhaler: {
    normalUse: `RESCUE INHALER (Albuterol/Salbutamol) - Normal Use:
- For quick relief when you feel short of breath
- Should need it 2 times per week or less if COPD is well-controlled
- Works within minutes but relief is temporary (4-6 hours)
- Shake well before each use
- Rinse mouth after use to prevent thrush`,

    overuseWarning: `RESCUE INHALER OVERUSE - Warning Signs:
- Using it DAILY = your COPD is not well-controlled
- Using it 3-4 times per day = concerning, contact your doctor soon
- Using it EVERY FEW HOURS = URGENT - you need evaluation today
- Using it and getting only PARTIAL or BRIEF relief = your lungs need more help

Side effects from overuse:
- Shakiness/tremor in hands
- Fast heartbeat
- Feeling jittery or anxious
These mean you're using it too much - your maintenance treatment needs adjustment.`,

    overuseAction: `If you're using your rescue inhaler every few hours:
1. This is NOT normal - it means your COPD is flaring up
2. The rescue inhaler cannot fix the underlying problem
3. You likely need steroids, antibiotics, or other treatment
4. Contact your care team TODAY or go to urgent care
5. Do NOT just keep using more rescue inhaler - get evaluated`,
  },

  /**
   * Maintenance Inhaler Education
   */
  maintenanceInhalers: {
    importance: `MAINTENANCE INHALERS - Why They're Different:
Your maintenance inhaler (like Spiriva/tiotropium, Advair, Symbicort, Breo) works DIFFERENTLY than your rescue inhaler:

- Maintenance: PREVENTS flare-ups, must take EVERY DAY, works slowly over time
- Rescue: RELIEVES symptoms quickly, use only when needed, temporary effect

NEVER stop your maintenance inhaler because you feel better - that's when you need it most!
NEVER stop it because you're using your rescue inhaler more - that's when you need BOTH.`,

    missedDoses: `RUNNING OUT OF MAINTENANCE INHALER:
- Running out for 1-2 days: Resume as soon as you get it
- Running out for 3+ days: You may be losing protection against flare-ups
- Running out WHILE having symptoms: URGENT - contact your care team

If you can't afford your inhaler or have trouble getting refills:
- Tell your care team right away
- There may be programs to help
- Don't just stop taking it - that's dangerous`,

    technique: `INHALER TECHNIQUE MATTERS:
- Follow the specific instructions for YOUR inhaler (each type is different)
- Ask your pharmacist or doctor to show you
- Using it wrong = medicine doesn't reach your lungs
- If you're not sure you're doing it right, ask for a check`,
  },

  /**
   * Steroid (Prednisone) Taper Guidance
   */
  steroidTaper: {
    importance: `PREDNISONE TAPER - Why You Must Finish It:
During a COPD flare-up, your doctor may prescribe prednisone (a steroid) for 5-7 days or longer.

WHY IT'S IMPORTANT:
- Steroids reduce inflammation in your lungs
- They help you recover from the flare-up
- Stopping early can cause your symptoms to REBOUND (come back worse)
- The inflammation needs the FULL course to settle down`,

    sideEffects: `PREDNISONE SIDE EFFECTS - What's Normal:
Common (usually manageable):
- Trouble sleeping
- Feeling jittery or wired
- Increased appetite
- Mood changes
- High blood sugar (important if diabetic)

These side effects are temporary and usually worth it to get your lungs better.
If side effects are severe, call your doctor - they may be able to adjust the dose, but do NOT stop on your own.`,

    earlyStopRisk: `STOPPING PREDNISONE EARLY:
- Symptoms often come back within days - sometimes WORSE than before
- You may end up needing a LONGER course or hospitalization
- If side effects are bothering you, call your doctor FIRST
- They can sometimes adjust the dose or give you something for the side effects
- Never just stop because you "feel better" - the inflammation isn't fully treated yet`,
  },

  /**
   * Sputum/Mucus Assessment
   */
  sputum: {
    colorGuide: `SPUTUM (MUCUS) COLOR GUIDE:
- CLEAR or WHITE: Usually your baseline COPD. Monitor but not urgent.
- YELLOW: May suggest infection. If new or increased, contact your doctor.
- GREEN: Likely bacterial infection. You probably need antibiotics - call today.
- THICK and hard to cough up: May need hydration, mucolytic, or treatment.
- PINK or BLOODY: URGENT - get evaluated today or go to ER.

Note: Color alone doesn't diagnose infection, but COLOR CHANGE from your usual is important.`,

    volumeChanges: `SPUTUM VOLUME CHANGES:
- Coughing up MORE than your usual amount = sign of flare-up
- Combined with color change (yellow/green) = likely COPD exacerbation
- With increased shortness of breath = needs evaluation
- If you can't clear it (too thick) = tell your doctor, you may need help`,
  },
};

/**
 * Dual Pathology (HF + COPD) Clinical Knowledge
 * Guidance for differentiating and managing combined conditions
 */
export const DUAL_PATHOLOGY_KNOWLEDGE = {
  /**
   * Differentiating HF vs COPD symptoms
   */
  differentiation: {
    overview: `HEART FAILURE vs COPD - Both cause shortness of breath, but look for differences:

SUGGESTS HEART FAILURE (HF):
- Weight gain (2-3+ pounds in a few days)
- Leg/ankle swelling that leaves dents when you press (pitting edema)
- Can't lie flat - wake up gasping (orthopnea, PND)
- Symptoms often WORSE at night
- Usually NO increased sputum production
- May have new or worse fatigue

SUGGESTS COPD EXACERBATION:
- Increased cough with MORE sputum than usual
- Sputum color change (yellow/green)
- Chest tightness with wheeze
- Often triggered by a cold or viral illness
- Rescue inhaler needed more frequently
- May have had recent exposure to someone sick

OFTEN BOTH TOGETHER:
When you have both HF and COPD, a viral illness can trigger BOTH to flare up at the same time.`,

    combinedFlare: `COMBINED HF + COPD FLARE - HIGH RISK SITUATION:
If you have BOTH of these:
1. HF signs: Weight gain + leg swelling + can't lie flat
2. COPD signs: Yellow/green sputum + increased cough + using rescue inhaler frequently

This is a DUAL EXACERBATION and you need URGENT or SAME-DAY evaluation.
Both your heart and lungs are struggling - this won't get better on its own.

Call your care team immediately or go to urgent care/ER if:
- You're getting worse despite rest
- You can't walk across the room without stopping
- You're using your rescue inhaler every few hours
- You have ANY emergency symptoms (severe SOB, chest pain, confusion)`,
  },

  /**
   * Medication considerations for dual pathology
   */
  medications: {
    betaBlockerCaution: `BETA BLOCKERS WITH COPD:
- You may be on a beta blocker (carvedilol, metoprolol) for your heart
- Some people worry these affect breathing, but heart-selective ones are usually safe
- NEVER stop your beta blocker without talking to your doctor
- If you think it's affecting your breathing, discuss it - but don't stop on your own`,

    diureticBalancing: `DIURETICS (WATER PILLS) WITH COPD:
- Your water pill helps remove fluid that strains your heart
- Skipping it can cause fluid backup AND make breathing worse
- Take it as prescribed even during a COPD flare
- If you're skipping it for convenience (bathroom trips), tell your doctor - timing can be adjusted`,

    inhalerInteractions: `INHALER SAFETY WITH HEART FAILURE:
- Your inhalers are generally safe for your heart
- Rescue inhaler overuse can cause fast heartbeat - another reason not to overuse it
- Maintenance inhalers help prevent flares that stress both your heart and lungs
- Take all your medications as prescribed - they work together`,
  },

  /**
   * When to escalate for dual pathology
   */
  escalationGuidance: {
    urgentTriggers: `WHEN TO ESCALATE URGENTLY (HF + COPD patient):
- Any HF urgent sign (rapid weight gain, new orthopnea, severe edema)
- Any COPD urgent sign (rescue inhaler overuse, yellow/green sputum, severe dyspnea)
- ESPECIALLY if you have BOTH at the same time
- Skipped diuretic + fluid symptoms
- Stopped maintenance inhaler + worsening breathing
- Stopped prednisone early + symptoms returning`,

    contextMatters: `CONTEXT IS IMPORTANT:
In patients with BOTH HF and COPD:
- A viral illness is HIGH RISK - can trigger both to flare
- Medication non-adherence affects BOTH conditions
- Symptoms can overlap - when in doubt, escalate
- These patients decompensate faster - early intervention is key`,
  },
};

/**
 * Get relevant clinical knowledge based on conversation topics
 */
export function getRelevantKnowledge(topics: string[]): string {
  const relevantSections: string[] = [];

  for (const topic of topics) {
    const topicLower = topic.toLowerCase();

    // HF-related topics
    if (
      topicLower.includes('weight') ||
      topicLower.includes('pound') ||
      topicLower.includes('gain')
    ) {
      relevantSections.push(
        `WEIGHT MONITORING:\n${HF_CLINICAL_KNOWLEDGE.weightManagement.dailyWeighing}\n\n${HF_CLINICAL_KNOWLEDGE.weightManagement.thresholds}`
      );
    }

    if (
      topicLower.includes('sodium') ||
      topicLower.includes('salt') ||
      topicLower.includes('diet') ||
      topicLower.includes('food')
    ) {
      relevantSections.push(
        `SODIUM RESTRICTION:\n${HF_CLINICAL_KNOWLEDGE.dietGuidance.sodiumRestriction}`
      );
    }

    if (
      topicLower.includes('lasix') ||
      topicLower.includes('furosemide') ||
      topicLower.includes('water pill')
    ) {
      relevantSections.push(
        `DIURETIC MEDICATION:\n${HF_CLINICAL_KNOWLEDGE.medicationEducation.furosemide}`
      );
    }

    if (topicLower.includes('entresto')) {
      relevantSections.push(
        `ENTRESTO MEDICATION:\n${HF_CLINICAL_KNOWLEDGE.medicationEducation.entresto}`
      );
    }

    if (
      topicLower.includes('shortness') ||
      topicLower.includes('breath') ||
      topicLower.includes('breathing') ||
      topicLower.includes('dyspnea')
    ) {
      relevantSections.push(`SHORTNESS OF BREATH:\n${HF_CLINICAL_KNOWLEDGE.warningSigns.dyspnea}`);
    }

    if (
      topicLower.includes('exercise') ||
      topicLower.includes('activity') ||
      topicLower.includes('walk')
    ) {
      relevantSections.push(
        `EXERCISE GUIDANCE:\n${HF_CLINICAL_KNOWLEDGE.activityGuidance.exercise}`
      );
    }

    // COPD-related topics
    if (
      topicLower.includes('copd') ||
      topicLower.includes('lung') ||
      topicLower.includes('pulmonary')
    ) {
      relevantSections.push(
        `COPD EXACERBATION SIGNS:\n${COPD_CLINICAL_KNOWLEDGE.exacerbationSigns.triad}`
      );
    }

    if (
      topicLower.includes('inhaler') ||
      topicLower.includes('albuterol') ||
      topicLower.includes('rescue') ||
      topicLower.includes('puffer')
    ) {
      relevantSections.push(
        `RESCUE INHALER GUIDANCE:\n${COPD_CLINICAL_KNOWLEDGE.rescueInhaler.overuseWarning}\n\n${COPD_CLINICAL_KNOWLEDGE.rescueInhaler.overuseAction}`
      );
    }

    if (
      topicLower.includes('sputum') ||
      topicLower.includes('mucus') ||
      topicLower.includes('phlegm') ||
      topicLower.includes('yellow') ||
      topicLower.includes('green')
    ) {
      relevantSections.push(
        `SPUTUM ASSESSMENT:\n${COPD_CLINICAL_KNOWLEDGE.sputum.colorGuide}`
      );
    }

    if (
      topicLower.includes('prednisone') ||
      topicLower.includes('steroid')
    ) {
      relevantSections.push(
        `PREDNISONE TAPER:\n${COPD_CLINICAL_KNOWLEDGE.steroidTaper.importance}\n\n${COPD_CLINICAL_KNOWLEDGE.steroidTaper.earlyStopRisk}`
      );
    }

    if (
      topicLower.includes('maintenance') ||
      topicLower.includes('spiriva') ||
      topicLower.includes('tiotropium') ||
      topicLower.includes('advair') ||
      topicLower.includes('symbicort')
    ) {
      relevantSections.push(
        `MAINTENANCE INHALER:\n${COPD_CLINICAL_KNOWLEDGE.maintenanceInhalers.importance}`
      );
    }

    // Dual pathology topics
    if (
      (topicLower.includes('heart') && topicLower.includes('lung')) ||
      (topicLower.includes('hf') && topicLower.includes('copd')) ||
      topicLower.includes('both conditions')
    ) {
      relevantSections.push(
        `HF vs COPD DIFFERENTIATION:\n${DUAL_PATHOLOGY_KNOWLEDGE.differentiation.overview}\n\n${DUAL_PATHOLOGY_KNOWLEDGE.differentiation.combinedFlare}`
      );
    }
  }

  return relevantSections.join('\n\n---\n\n');
}

/**
 * Get teach-back verification questions for a topic
 */
export function getTeachBackQuestions(topic: string): string[] {
  const topicLower = topic.toLowerCase();

  if (topicLower.includes('weight')) {
    return [
      'Can you tell me in your own words when you should call your doctor about weight changes?',
      'What time of day should you weigh yourself?',
    ];
  }

  if (topicLower.includes('sodium') || topicLower.includes('salt')) {
    return [
      'Can you name 2 or 3 foods that are high in sodium that you should avoid?',
      'How can you tell if a food is low in sodium by reading the label?',
    ];
  }

  if (topicLower.includes('medication')) {
    return [
      "Can you tell me why it's important to take your heart medications every day?",
      'What should you do if you miss a dose?',
    ];
  }

  return [
    'Can you tell me in your own words what you learned?',
    'Do you have any questions about what we discussed?',
  ];
}

/**
 * Get medication-specific warnings
 */
export function getMedicationWarnings(medicationName: string): string {
  const nameLower = medicationName.toLowerCase();

  if (nameLower.includes('lasix') || nameLower.includes('furosemide')) {
    return 'Important: Take this in the morning to avoid nighttime bathroom trips. Stand up slowly to prevent dizziness. Call your doctor if you have muscle cramps or extreme thirst.';
  }

  if (nameLower.includes('entresto')) {
    return 'Important: Take this twice daily, 12 hours apart. Do NOT skip doses. This medication helps prevent hospital readmissions. Call your doctor if you develop swelling of your face or tongue.';
  }

  if (nameLower.includes('carvedilol') || nameLower.includes('metoprolol')) {
    return 'Important: Never stop this medication suddenly. It may make you feel tired at first, but this usually improves. Take at the same time each day. Call your doctor if your heart rate is below 50 or you feel very dizzy.';
  }

  if (nameLower.includes('lisinopril') || nameLower.includes('enalapril')) {
    return 'Important: You may develop a dry cough - this is common. Stand up slowly to prevent dizziness. Call your doctor immediately if you develop swelling of your face, lips, or tongue.';
  }

  return 'Important: Take this medication exactly as prescribed. Do not skip doses or stop taking it without talking to your doctor first.';
}

/**
 * Plain-language names and one-line purposes for the medicines HF patients
 * actually take (MED-11 / Dr. Jawad, Aug 7).
 *
 * On the re-test Heather named drugs the way the chart does — "carvedilol",
 * "spironolactone" — and patients did not recognize them, so a "yes I'm taking
 * everything" meant nothing. Naming the lay term alongside the drug ("your
 * water pill, furosemide") is what makes the answer trustworthy.
 *
 * `purpose` is a plain statement of what the medicine is FOR. It is never dose
 * advice and never a reason to change anything — those stay with the care team.
 * Keys are lowercase generic or brand names; match with `getMedicationLayTerm`,
 * which handles substring matching against a free-text medication name.
 */
/**
 * Brand → generic map (moved here from apps/api medicine-reference on
 * 2026-08-20 so the voice adherence tool — packages/triage — can resolve
 * "Lasix" to the furosemide row instead of creating a junk one).
 */
export const BRAND_TO_GENERIC: Record<string, string> = {
  lasix: 'furosemide',
  demadex: 'torsemide',
  bumex: 'bumetanide',
  coreg: 'carvedilol',
  'toprol xl': 'metoprolol',
  toprol: 'metoprolol',
  lopressor: 'metoprolol',
  zebeta: 'bisoprolol',
  entresto: 'sacubitril valsartan',
  diovan: 'valsartan',
  cozaar: 'losartan',
  prinivil: 'lisinopril',
  zestril: 'lisinopril',
  vasotec: 'enalapril',
  aldactone: 'spironolactone',
  inspra: 'eplerenone',
  jardiance: 'empagliflozin',
  farxiga: 'dapagliflozin',
  lanoxin: 'digoxin',
};

/**
 * Dose-form and release words that are never part of a medicine's name. Moved
 * unchanged (same words, same order) out of `normalizeIngredient` in
 * apps/api/src/lib/medicine-reference.ts, so the paper-facts name key
 * (packages/triage/src/paper-facts/lookup.ts) folds names with the same words
 * without importing the database. Matched as whole words only.
 */
export const MEDICINE_DOSE_FORM_WORDS: readonly string[] = [
  'tablet',
  'tablets',
  'tab',
  'tabs',
  'capsule',
  'caps',
  'cap',
  'pill',
  'solution',
  'suspension',
  'injection',
  'syrup',
  'oral',
  'er',
  'sr',
  'xl',
  'xr',
  'cr',
  'la',
  'dr',
  'odt',
  'patch',
  'cream',
  'gel',
];

/** Frequency words that are never part of a medicine's name (moved unchanged, as above). */
export const MEDICINE_FREQUENCY_WORDS: readonly string[] = [
  'once',
  'twice',
  'daily',
  'day',
  'bid',
  'tid',
  'qid',
  'qhs',
  'prn',
  'weekly',
  'nightly',
  'morning',
  'evening',
];

/** Release qualifiers that read as letters ("Toprol XL"), so title case keeps them upper case. */
const RELEASE_QUALIFIER_WORDS = new Set(['er', 'sr', 'xl', 'xr', 'cr', 'la', 'dr', 'odt']);

/**
 * Title case for a medicine name a patient may hear: "LASIX" and "lasix" both
 * read "Lasix", "KLOR-CON M" reads "Klor-Con M", "toprol xl" reads "Toprol XL".
 */
export function titleCaseMedicineName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .split(' ')
    .map((word) =>
      RELEASE_QUALIFIER_WORDS.has(word)
        ? word.toUpperCase()
        : word.replace(/(^|-)([a-z])/g, (_m, sep: string, letter: string) => `${sep}${letter.toUpperCase()}`)
    )
    .join(' ');
}

/** Lowercase, letters and digits only, single spaces, without the word "and". */
function foldGenericName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((token) => token && token !== 'and')
    .join(' ');
}

/**
 * The reverse of BRAND_TO_GENERIC: every brand in that map that names this
 * generic, title-cased, in map order. "furosemide" gives ["Lasix"];
 * "sacubitril valsartan", "Sacubitril/Valsartan" and "sacubitril and valsartan"
 * give ["Entresto"]; a generic the map does not know gives []. General names
 * only: which one a patient has is on their papers or their bottle.
 */
export function brandNamesForGeneric(generic: string): string[] {
  if (typeof generic !== 'string') return [];
  const key = foldGenericName(generic);
  if (!key) return [];
  const brands: string[] = [];
  for (const [brand, mapped] of Object.entries(BRAND_TO_GENERIC)) {
    if (foldGenericName(mapped) !== key) continue;
    const display = titleCaseMedicineName(brand);
    if (!brands.includes(display)) brands.push(display);
  }
  return brands;
}

/**
 * One comparison key per drug: separators normalized, first token, brand
 * mapped to generic. "Lasix", "furosemide 40 mg", and "Furosemide" all
 * resolve to 'furosemide'; "Entresto" and "sacubitril/valsartan" both
 * resolve to 'sacubitril'.
 */
export function medicationResolutionKey(medicationName: string): string {
  const normalized = medicationName
    .trim()
    .toLowerCase()
    .replace(/[/-]/g, ' ')
    .replace(/\s+/g, ' ');
  if (!normalized) return '';
  const mapped = BRAND_TO_GENERIC[normalized] ?? normalized;
  const firstToken = mapped.split(/\s+/)[0] ?? mapped;
  return BRAND_TO_GENERIC[firstToken] ?? firstToken;
}

export const MED_LAY_TERMS: Record<string, { lay: string; purpose: string }> = {
  // GDMT four — the pillars.
  furosemide: { lay: 'water pill', purpose: 'helps your body get rid of extra fluid' },
  torsemide: { lay: 'water pill', purpose: 'helps your body get rid of extra fluid' },
  bumetanide: { lay: 'water pill', purpose: 'helps your body get rid of extra fluid' },
  lasix: { lay: 'water pill', purpose: 'helps your body get rid of extra fluid' },
  carvedilol: { lay: 'heart-rate pill', purpose: 'slows the heart a little so it pumps more easily' },
  metoprolol: { lay: 'heart-rate pill', purpose: 'slows the heart a little so it pumps more easily' },
  bisoprolol: { lay: 'heart-rate pill', purpose: 'slows the heart a little so it pumps more easily' },
  entresto: { lay: 'heart-failure pill', purpose: 'takes strain off the heart and helps keep you out of hospital' },
  sacubitril: { lay: 'heart-failure pill', purpose: 'takes strain off the heart and helps keep you out of hospital' },
  valsartan: { lay: 'blood-pressure pill', purpose: 'relaxes blood vessels so the heart works less hard' },
  losartan: { lay: 'blood-pressure pill', purpose: 'relaxes blood vessels so the heart works less hard' },
  lisinopril: { lay: 'blood-pressure pill', purpose: 'relaxes blood vessels so the heart works less hard' },
  enalapril: { lay: 'blood-pressure pill', purpose: 'relaxes blood vessels so the heart works less hard' },
  spironolactone: { lay: 'fluid and potassium pill', purpose: 'helps with fluid while protecting your potassium' },
  eplerenone: { lay: 'fluid and potassium pill', purpose: 'helps with fluid while protecting your potassium' },
  dapagliflozin: { lay: 'heart and kidney pill', purpose: 'protects the heart and kidneys and helps with fluid' },
  empagliflozin: { lay: 'heart and kidney pill', purpose: 'protects the heart and kidneys and helps with fluid' },
  farxiga: { lay: 'heart and kidney pill', purpose: 'protects the heart and kidneys and helps with fluid' },
  jardiance: { lay: 'heart and kidney pill', purpose: 'protects the heart and kidneys and helps with fluid' },
  // Common companions.
  digoxin: { lay: 'heart pill', purpose: 'helps the heart beat more steadily' },
  amiodarone: { lay: 'heart-rhythm pill', purpose: 'helps keep the heartbeat regular' },
  warfarin: { lay: 'blood thinner', purpose: 'helps prevent clots' },
  apixaban: { lay: 'blood thinner', purpose: 'helps prevent clots' },
  eliquis: { lay: 'blood thinner', purpose: 'helps prevent clots' },
  rivaroxaban: { lay: 'blood thinner', purpose: 'helps prevent clots' },
  atorvastatin: { lay: 'cholesterol pill', purpose: 'helps keep cholesterol down' },
  rosuvastatin: { lay: 'cholesterol pill', purpose: 'helps keep cholesterol down' },
  potassium: { lay: 'potassium supplement', purpose: 'replaces potassium the water pill washes out' },
  hydralazine: { lay: 'blood-pressure pill', purpose: 'relaxes blood vessels so the heart works less hard' },
  isosorbide: { lay: 'blood-vessel pill', purpose: 'opens blood vessels to ease the heart’s workload' },
};

/** Spanish lay terms, keyed the same way. Purposes mirror the English ones. */
export const MED_LAY_TERMS_ES: Record<string, { lay: string; purpose: string }> = {
  furosemide: { lay: 'pastilla para el agua', purpose: 'ayuda a su cuerpo a eliminar el líquido de más' },
  torsemide: { lay: 'pastilla para el agua', purpose: 'ayuda a su cuerpo a eliminar el líquido de más' },
  bumetanide: { lay: 'pastilla para el agua', purpose: 'ayuda a su cuerpo a eliminar el líquido de más' },
  lasix: { lay: 'pastilla para el agua', purpose: 'ayuda a su cuerpo a eliminar el líquido de más' },
  carvedilol: { lay: 'pastilla para el ritmo del corazón', purpose: 'baja un poco el pulso para que el corazón bombee con menos esfuerzo' },
  metoprolol: { lay: 'pastilla para el ritmo del corazón', purpose: 'baja un poco el pulso para que el corazón bombee con menos esfuerzo' },
  bisoprolol: { lay: 'pastilla para el ritmo del corazón', purpose: 'baja un poco el pulso para que el corazón bombee con menos esfuerzo' },
  entresto: { lay: 'pastilla para la insuficiencia cardíaca', purpose: 'le quita carga al corazón y ayuda a evitar hospitalizaciones' },
  sacubitril: { lay: 'pastilla para la insuficiencia cardíaca', purpose: 'le quita carga al corazón y ayuda a evitar hospitalizaciones' },
  valsartan: { lay: 'pastilla para la presión', purpose: 'relaja los vasos sanguíneos para que el corazón trabaje menos' },
  losartan: { lay: 'pastilla para la presión', purpose: 'relaja los vasos sanguíneos para que el corazón trabaje menos' },
  lisinopril: { lay: 'pastilla para la presión', purpose: 'relaja los vasos sanguíneos para que el corazón trabaje menos' },
  enalapril: { lay: 'pastilla para la presión', purpose: 'relaja los vasos sanguíneos para que el corazón trabaje menos' },
  spironolactone: { lay: 'pastilla para el líquido y el potasio', purpose: 'ayuda con el líquido y cuida su potasio' },
  eplerenone: { lay: 'pastilla para el líquido y el potasio', purpose: 'ayuda con el líquido y cuida su potasio' },
  dapagliflozin: { lay: 'pastilla para el corazón y los riñones', purpose: 'protege el corazón y los riñones y ayuda con el líquido' },
  empagliflozin: { lay: 'pastilla para el corazón y los riñones', purpose: 'protege el corazón y los riñones y ayuda con el líquido' },
  farxiga: { lay: 'pastilla para el corazón y los riñones', purpose: 'protege el corazón y los riñones y ayuda con el líquido' },
  jardiance: { lay: 'pastilla para el corazón y los riñones', purpose: 'protege el corazón y los riñones y ayuda con el líquido' },
  digoxin: { lay: 'pastilla para el corazón', purpose: 'ayuda a que el corazón lata de forma más estable' },
  amiodarone: { lay: 'pastilla para el ritmo cardíaco', purpose: 'ayuda a mantener el latido regular' },
  warfarin: { lay: 'anticoagulante', purpose: 'ayuda a prevenir coágulos' },
  apixaban: { lay: 'anticoagulante', purpose: 'ayuda a prevenir coágulos' },
  eliquis: { lay: 'anticoagulante', purpose: 'ayuda a prevenir coágulos' },
  rivaroxaban: { lay: 'anticoagulante', purpose: 'ayuda a prevenir coágulos' },
  atorvastatin: { lay: 'pastilla para el colesterol', purpose: 'ayuda a mantener bajo el colesterol' },
  rosuvastatin: { lay: 'pastilla para el colesterol', purpose: 'ayuda a mantener bajo el colesterol' },
  potassium: { lay: 'suplemento de potasio', purpose: 'repone el potasio que elimina la pastilla para el agua' },
  hydralazine: { lay: 'pastilla para la presión', purpose: 'relaja los vasos sanguíneos para que el corazón trabaje menos' },
  isosorbide: { lay: 'pastilla para los vasos sanguíneos', purpose: 'abre los vasos para aliviar el trabajo del corazón' },
};

/**
 * Look up the lay term for a free-text medication name ("Carvedilol 12.5mg BID"
 * → "heart-rate pill"). Returns undefined when the drug is not in the map, in
 * which case callers must name it plainly rather than invent a lay term.
 */
export function getMedicationLayTerm(
  medicationName: string,
  language: 'en' | 'es' = 'en'
): { lay: string; purpose: string } | undefined {
  const table = language === 'es' ? MED_LAY_TERMS_ES : MED_LAY_TERMS;
  const name = medicationName.trim().toLowerCase();
  if (!name) return undefined;
  if (table[name]) return table[name];
  // Substring match so dosage/frequency text does not defeat the lookup.
  for (const key of Object.keys(table)) {
    if (name.includes(key)) return table[key];
  }
  return undefined;
}
