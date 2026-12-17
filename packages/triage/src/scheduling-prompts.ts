/**
 * Scheduling Prompt Definitions
 * Scenarios where the AI companion should help schedule appointments
 */

import { PATIENT_CONFIRMED_CALLBACK_RULE_EN } from './scheduling-confirmation';

export interface SchedulingPrompt {
    id: string;
    name: string;
    triggerPatterns: string[];
    appointmentType: string;
    defaultPriority: 'urgent' | 'normal' | 'low';
    systemInstruction: string;
}

export const schedulingPrompts: SchedulingPrompt[] = [
    {
        id: 'follow-up-visit',
        name: 'Follow-up Visit Scheduling',
        triggerPatterns: [
            'schedule',
            'appointment',
            'come in',
            'see the doctor',
            'follow up',
            'next visit',
            'check-up',
            'when should I come',
            'need to see',
            'visit',
        ],
        appointmentType: 'follow_up_visit',
        defaultPriority: 'normal',
        systemInstruction: `
When patient mentions wanting to schedule a follow-up visit:
1. Confirm the type of visit they need
2. Ask about date/time preferences ("Do you have a preferred day or time of day?")
3. Confirm any provider preferences
4. Use create_scheduled_appointment with patientConfirmed=true
5. Say: "I've noted your request for a follow-up. Your care team will confirm the exact date and time with you shortly."
    `.trim(),
    },
    {
        id: 'specialist-referral',
        name: 'Specialist Referral Scheduling',
        triggerPatterns: [
            'specialist',
            'cardiologist',
            'see someone',
            'referred',
            'another doctor',
            'expert',
            'heart doctor',
            'referral',
        ],
        appointmentType: 'specialist_referral',
        defaultPriority: 'normal',
        systemInstruction: `
When patient needs a specialist appointment:
1. Confirm which type of specialist
2. Note any urgency indicators from the conversation
3. Use create_scheduled_appointment with appropriate priority
4. Say: "I've logged this specialist referral request. Your care team will work on getting you an appointment and will be in touch."
    `.trim(),
    },
    {
        id: 'lab-work',
        name: 'Lab Work Scheduling',
        triggerPatterns: [
            'blood work',
            'labs',
            'blood test',
            'testing',
            'get checked',
            'lab',
            'draw blood',
        ],
        appointmentType: 'lab_work',
        defaultPriority: 'normal',
        systemInstruction: `
When patient needs lab work:
1. Confirm the type of labs needed if known
2. Ask about fasting requirements awareness
3. Use create_scheduled_appointment
4. Say: "I've noted your lab work request. Your care team will schedule this and let you know if you need to fast beforehand."
    `.trim(),
    },
    {
        id: 'medication-review',
        name: 'Medication Review Scheduling',
        triggerPatterns: [
            'medication review',
            'review my medications',
            'talk about my meds',
            'pill bottles',
            'bring my medications',
            'reconciliation',
        ],
        appointmentType: 'medication_review',
        defaultPriority: 'normal',
        systemInstruction: `
When patient needs a medication review:
1. Confirm they want to review their current medications
2. Ask if they have any specific concerns about their medications
3. Use create_scheduled_appointment
4. Say: "I've noted your medication review request. Please gather all your medication bottles before the appointment. Your care team will be in touch to confirm the date."
    `.trim(),
    },
    {
        id: 'telehealth',
        name: 'Telehealth Visit Scheduling',
        triggerPatterns: [
            'video call',
            'telehealth',
            'virtual visit',
            'phone appointment',
            'zoom call',
            'can\'t come in',
            'talk on the phone',
        ],
        appointmentType: 'telehealth',
        defaultPriority: 'normal',
        systemInstruction: `
When patient prefers a telehealth visit:
1. Confirm they have access to video call or phone
2. Ask about preferred date/time
3. Use create_scheduled_appointment with appointmentType="telehealth"
4. Say: "I've noted your preference for a video/phone visit. Your care team will confirm the details and send you instructions on how to join."
    `.trim(),
    },
    {
        id: 'urgent-visit',
        name: 'Urgent Visit Request',
        triggerPatterns: [
            'urgent',
            'as soon as possible',
            'asap',
            'right away',
            'today',
            'tomorrow',
            'emergency',
            'really need',
            'can\'t wait',
        ],
        appointmentType: 'follow_up_visit',
        defaultPriority: 'urgent',
        systemInstruction: `
When patient expresses urgency about being seen:
1. First assess if this is a true medical emergency requiring 911
2. If not emergency but genuinely urgent, use create_scheduled_appointment with priority="urgent"
3. Say: "I understand you need to be seen soon. I'm marking this as urgent for your care team, and they will prioritize getting you an appointment quickly."
    `.trim(),
    },
];

/**
 * Get scheduling prompt by ID
 */
export function getSchedulingPrompt(id: string): SchedulingPrompt | undefined {
    return schedulingPrompts.find((prompt) => prompt.id === id);
}

/**
 * Appointment type options for the AI tool
 */
export const appointmentTypes = [
    'follow_up_visit',
    'specialist_referral',
    'lab_work',
    'medication_review',
    'primary_care',
    'cardiology',
    'telehealth',
    'other',
] as const;

export type AppointmentType = (typeof appointmentTypes)[number];

/**
 * Build system prompt additions for scheduling detection
 */
export function buildSchedulingInstructions(): string {
    const triggerList = schedulingPrompts
        .map((p) => `• ${p.name}: ${p.triggerPatterns.slice(0, 4).join(', ')}...`)
        .join('\n');

    return `
=== SCHEDULING DETECTION ===
When the care manager has prompted you to help schedule an appointment, or when the 
patient asks about scheduling:

1. CONFIRM the appointment type and patient's preferences
2. ASK about preferred dates/times/locations ("Do you have a preferred day or time of day?")
3. VERIFY the patient wants to proceed ("Would you like me to note this for scheduling?")
4. USE create_scheduled_appointment tool with all gathered details
5. REASSURE: "Your care team will confirm the details and reach out to finalize."

IMPORTANT: Only use create_scheduled_appointment when:
- Patient explicitly asked for or agreed to scheduling/callback timing, OR
- Care manager has prompted you to help with scheduling
- ${PATIENT_CONFIRMED_CALLBACK_RULE_EN}

After calling create_scheduled_appointment:
1. Confirm: "I've noted your appointment request."
2. Set expectations: "Your care team will confirm the exact time with you."
3. Ask if there's anything else: "Is there anything else you'd like me to tell them?"

Scheduling Triggers:
${triggerList}
`.trim();
}
