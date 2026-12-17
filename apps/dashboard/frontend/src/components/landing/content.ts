/**
 * Landing page copy that is shared between components or mirrored elsewhere.
 * The full copy deck is docs/website/LANDING_COPY_2026-11.md.
 */

export const CTA_LABEL = 'Request a demo';
export const HEATHER_ROLE = 'AI clinical orchestrator';

export type Actor = 'patient' | 'heather' | 'clinic' | 'team';
export type Channel = 'call-patient' | 'text' | 'call-clinic' | 'alert' | 'visit';

export type JourneyStep = {
  id: string;
  day: string;
  channel: Channel;
  channelLabel: string;
  title: string;
  detail: string;
  result: string;
  /** Who contacts whom in this step, in order (drawn as labeled arrows on the stage diagram). */
  links: Array<{ from: Actor; to: Actor; label: string }>;
  /** The same thing in words, shown on every row. */
  route: string;
  /** Short lines shown on the stage while the step is active. */
  lines: Array<{ who: Actor; text: string }>;
  /** Included in the short cut shown in the hero. */
  inShortCut?: boolean;
  /** What Heather is doing, for the hero's "now" box (short cut steps only). */
  now?: string;
};

/** One fictional patient's week. Heather only does things she can do. */
export const JOURNEY: JourneyStep[] = [
  {
    id: 'plan',
    day: 'Day 0',
    channel: 'call-patient',
    channelLabel: 'Call to patient',
    title: 'Heather calls Rosa as she leaves the ER.',
    detail: 'She goes over the plan in plain words. Rosa says it back in her own words.',
    result: 'Plan understood',
    links: [{ from: 'heather', to: 'patient', label: 'Call' }],
    route: 'Heather → Rosa',
    lines: [
      { who: 'heather', text: 'Can you tell me the plan in your own words?' },
      { who: 'patient', text: 'Rest the ankle. See orthopedics Thursday. Come back if it gets worse.' },
    ],
    inShortCut: true,
    now: 'Going over the plan with the patient, in plain words.',
  },
  {
    id: 'barrier',
    day: 'Day 1',
    channel: 'text',
    channelLabel: 'Text from patient',
    title: 'Rosa texts that she has no ride on Thursday.',
    detail: "She can't get to her orthopedics visit.",
    result: 'Barrier found',
    links: [{ from: 'patient', to: 'heather', label: 'Text' }],
    route: 'Rosa → Heather',
    lines: [
      { who: 'patient', text: "I don't have a ride on Thursday." },
      { who: 'heather', text: 'Thanks for telling me. I will call the clinic about another time.' },
    ],
  },
  {
    id: 'clinic',
    day: 'Day 1',
    channel: 'call-clinic',
    channelLabel: 'Call to clinic',
    title: 'Heather calls the orthopedics clinic.',
    detail: 'The visit moves to Friday at 10:40, when her daughter can drive. Still in network.',
    result: 'Visit moved',
    links: [{ from: 'heather', to: 'clinic', label: 'Call' }],
    route: 'Heather → Clinic',
    lines: [
      { who: 'heather', text: 'Do you have a time on Friday morning?' },
      { who: 'clinic', text: 'Friday at 10:40 is open.' },
    ],
    inShortCut: true,
    now: 'Calling the clinic to move the visit to Friday.',
  },
  {
    id: 'concern',
    day: 'Day 3',
    channel: 'call-patient',
    channelLabel: 'Call to patient',
    title: 'Rosa says the swelling is worse.',
    detail: 'Heather asks follow-up questions from the protocol.',
    result: 'Concern found',
    links: [{ from: 'heather', to: 'patient', label: 'Check-in call' }],
    route: 'Heather → Rosa',
    lines: [
      { who: 'patient', text: 'The swelling is worse today.' },
      { who: 'heather', text: 'When did it get worse? Is anything else new?' },
    ],
  },
  {
    id: 'alert',
    day: 'Day 3',
    channel: 'alert',
    channelLabel: 'Alert to care team',
    title: 'Heather alerts the care team.',
    detail: 'They get a short summary. A nurse calls Rosa the same day.',
    result: 'Nurse called',
    links: [
      { from: 'heather', to: 'team', label: 'Alert' },
      { from: 'team', to: 'patient', label: 'Nurse calls' },
    ],
    route: 'Heather → Care team → Rosa',
    lines: [
      { who: 'heather', text: 'Rosa, day 3. Swelling worse since last night. Visit is Friday at 10:40.' },
      { who: 'team', text: 'Got it. A nurse is calling her today.' },
    ],
    inShortCut: true,
    now: 'The swelling is worse. Alerting the care team.',
  },
  {
    id: 'reminder',
    day: 'Day 4',
    channel: 'text',
    channelLabel: 'Text to patient',
    title: 'Heather sends a reminder.',
    detail: 'Friday at 10:40, orthopedics. Rosa confirms.',
    result: 'Confirmed',
    links: [
      { from: 'heather', to: 'patient', label: 'Reminder' },
      { from: 'patient', to: 'heather', label: 'Confirms' },
    ],
    route: 'Heather → Rosa → Heather',
    lines: [
      { who: 'heather', text: 'Reminder: orthopedics tomorrow at 10:40.' },
      { who: 'patient', text: 'I will be there.' },
    ],
  },
  {
    id: 'visit',
    day: 'Day 5',
    channel: 'visit',
    channelLabel: 'Visit confirmed',
    title: 'Rosa is seen in the clinic.',
    detail: 'Heather confirms the visit happened.',
    result: 'Loop closed',
    links: [
      { from: 'patient', to: 'clinic', label: 'Visit' },
      { from: 'heather', to: 'clinic', label: 'Confirms' },
    ],
    route: 'Rosa → Clinic, Heather confirms',
    lines: [
      { who: 'clinic', text: 'Rosa was seen today at 10:40.' },
      { who: 'heather', text: 'Visit attended. Loop closed.' },
    ],
    inShortCut: true,
    now: 'Confirming the visit happened.',
  },
];

/** Mirrored in the FAQPage JSON-LD in index.html. Change both together. */
export const FAQ_ITEMS: Array<{ q: string; a: string }> = [
  {
    q: 'Is Heather a replacement for our nurses?',
    a: 'No. Heather does the follow-up calls, texts and scheduling, so your nurses spend their time on the patients who need a person. Clinical decisions stay with your clinicians.',
  },
  {
    q: 'Does Heather give medical advice?',
    a: 'No. She reinforces the discharge plan your clinicians wrote. She does not diagnose, prescribe, or change treatment. In an emergency, patients are told to call 911.',
  },
  {
    q: 'What happens when a patient reports a concern?',
    a: 'Heather asks follow-up questions from the protocol and alerts your care team with a short summary. Before launch, we agree with you who gets each alert.',
  },
  {
    q: 'Do we need EHR integration to start?',
    a: 'No. Heather works from the discharge plan your clinicians wrote. Your privacy, security and legal reviews still apply.',
  },
  {
    q: 'How do we get started?',
    a: 'We start with one group of your ER patients and agree on the measure before launch. Request a demo and we will walk through it.',
  },
];
