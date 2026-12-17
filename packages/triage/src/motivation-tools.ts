import type { ChatCompletionTool } from 'openai/resources/chat/completions';

/**
 * Motivational Interviewing tools
 *
 * These tools expose curated MI example language to the model.
 * The model should treat the returned text as EXAMPLE LANGUAGE to
 * model its next response on, not as patient-facing text to send verbatim.
 */

const CATEGORY_ENUM = ['Symptoms', 'Weight', 'Medications', 'Diet', 'Escalation'] as const;
const STAGE_ENUM = [
  'pre_contemplation',
  'contemplation',
  'preparation',
  'action',
  'maintenance',
  'relapse',
] as const;


/**
 * Tool 1: select_motivational_strategy
 *
 * Given a topic/category and transtheoretical stage, returns:
 * - recommendedQuestionType: which MI technique to lean on
 * - exampleLanguageBlock: full block of curated example language
 *   for that (stage, category) from PART B of the compendium
 * - rationale: short explanation for logging/debugging
 */
export function getMotivationalStrategyTool(): ChatCompletionTool {
  const categoryDesc =
    'The main topic currently being discussed with the patient. One of: Symptoms, Weight, Medications, Diet, Escalation.';
  const stageDesc =
    'Current stage of the motivation conversation, using the transtheoretical model: pre_contemplation, contemplation, preparation, action, maintenance, relapse.';

  return {
    type: 'function',
    function: {
      name: 'select_motivational_strategy',
      description:
        [
          'Select an appropriate motivational interviewing (MI) strategy for the current topic and stage of change,',
          'and return a block of curated example language the agent can MODEL its next response on.',
          '',
          'This tool does NOT produce patient-facing text to send verbatim.',
          'Instead, it returns example language drawn from a curated script compendium so the agent can synthesize a new,',
          'patient-specific reply in the same style.',
          '',
          'MI techniques available (recommendedQuestionType):',
          '1. open_ended_question – Invite the patient to share in their own words, avoiding yes/no.',
          '2. affirmation – Recognize strengths, efforts, and positive behaviors.',
          '3. simple_reflection – Mirror back what the patient said to show understanding.',
          '4. complex_reflection – Add meaning/emotion/value beyond what was explicitly said.',
          '5. amplified_reflection – Gently overstate sustain talk to invite reconsideration.',
          '6. double_sided_reflection – Reflect both sides of ambivalence using "and", not "but".',
          '7. summary – Organize and reflect back key themes, often to transition.',
          '8. elicit_provide_elicit – Ask permission, provide brief info, then check understanding/reaction.',
          '9. confidence_ruler – Explore self-efficacy on a 0–10 scale and what would move it.',
          '10. exploring_gap – Highlight the gap between current behavior and deeper values/goals.',
          '11. normalizing – Reduce shame by emphasizing that struggles are common.',
          '12. reframing – Offer a more constructive interpretation of the situation.',
          '13. rolling_with_resistance – Avoid arguing; support autonomy and keep the conversation collaborative.',
          '',
          'Returned exampleLanguageBlock should be used as stylistic and structural guidance only.',
        ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: CATEGORY_ENUM as unknown as string[],
            description: categoryDesc,
          },
          stage: {
            type: 'string',
            enum: STAGE_ENUM as unknown as string[],
            description: stageDesc,
          },
        },
        required: ['category', 'stage'],
      },
    },
  };
}

/**
 * Tool 2: build_motivational_question
 *
 * Given a specific MI technique and topic category, returns:
 * - exampleLanguageBlock: full block of curated example language for that technique
 *   across all categories from PART A of the compendium
 * - styleNotes: optional guidance on tone/intent
 *
 * The agent should read the block and then craft a new, patient-specific response
 * modeled on the examples, not copy them verbatim.
 */
export function getMotivationalQuestionTool(): ChatCompletionTool {
  const techniqueList = [
    'open_ended_question',
    'affirmation',
    'simple_reflection',
    'complex_reflection',
    'amplified_reflection',
    'double_sided_reflection',
    'summary',
    'elicit_provide_elicit',
    'confidence_ruler',
    'exploring_gap',
    'normalizing',
    'reframing',
    'rolling_with_resistance',
  ] as const;

  return {
    type: 'function',
    function: {
      name: 'build_motivational_question',
      description:
        [
          'Return a block of curated example motivational interviewing (MI) language for a given technique and category.',
          'This block contains example questions and statements from a heart-failure–specific script compendium.',
          '',
          'The agent MUST NOT send this text verbatim.',
          'Instead, it should read the examples and then synthesize a new, brief, plain-language response in the same MI style,',
          'consistent with channel constraints (e.g., SMS length, no medical advice, escalation safety rules).',
          '',
          'questionType options (MI techniques):',
          '1. open_ended_question',
          '2. affirmation',
          '3. simple_reflection',
          '4. complex_reflection',
          '5. amplified_reflection',
          '6. double_sided_reflection',
          '7. summary',
          '8. elicit_provide_elicit',
          '9. confidence_ruler',
          '10. exploring_gap',
          '11. normalizing',
          '12. reframing',
          '13. rolling_with_resistance',
        ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: CATEGORY_ENUM as unknown as string[],
            description:
              'The main topic for which example MI language is requested. One of: Symptoms, Weight, Medications, Diet, Escalation.',
          },
          questionType: {
            type: 'string',
            enum: techniqueList as unknown as string[],
            description:
              'Which motivational interviewing technique to draw examples from (e.g., open_ended_question, affirmation, double_sided_reflection).',
          },
        },
        required: ['category', 'questionType'],
      },
    },
  };
}

