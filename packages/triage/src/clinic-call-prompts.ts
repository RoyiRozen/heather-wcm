/**
 * Clinic-call persona (Consumer Heather, Wave 5.1): Heather calling a clinic
 * ON BEHALF of the user to ask about / book an appointment. Professional,
 * brisk, receptionist-respectful. Minimal disclosure charter: the user's name,
 * DOB only if the clinic needs it to book, referral source; never conditions
 * or history beyond the referral line. Pure text — no model or DB access.
 */

export interface ClinicCallBrief {
  /** 'inquire' = get earliest slots + requirements; 'book' = confirm ONE specific slot. */
  mode: 'inquire' | 'book';
  userFullName: string;
  /** Spoken only if the clinic asks for it to book. */
  userDob?: string | null;
  userPhoneForCallback?: string | null;
  clinicName: string;
  providerName?: string | null;
  specialty?: string | null;
  referringProvider?: string | null;
  /** Human phrasing, e.g. "Tuesday or Thursday mornings, any time after Sept 1". */
  availabilityWindows?: string | null;
  /** For mode 'book': the exact slot to confirm, e.g. "Tuesday September 1 at 10:15 AM". */
  slotToBook?: string | null;
  insuranceName?: string | null;
  /** Anything else the user asked Heather to find out. */
  extraQuestions?: string[];
  maxHoldMinutes?: number;
  /**
   * The person being called can book the appointment directly (a care
   * coordinator/navigator, not an external clinic). Switches the goal to the
   * booking script: ask them to book now, read the date back, and report a
   * live-confirmed booking as `booked` vs a "will book after the call" promise
   * as an offered slot. Left unset for consumer clinic calls (Heather inquires).
   */
  calleeCanBook?: boolean;
  /**
   * Human-readable current date, e.g. "Friday, September 18, 2026". Lets Heather
   * resolve relative dates ("this Friday", "tomorrow") into an actual calendar
   * date herself instead of asking the coordinator what today is.
   */
  currentDateLabel?: string;
  /**
   * ED transitions (FEATURE_ED_TRANSITIONS). The routed destination and what the
   * visit is FOR, so the coordinator is asked to book the right thing at the
   * right place. All optional; each renders one short CALL FACTS line and
   * nothing is invented when absent.
   */
  /** The routed destination's label, e.g. "Riverside Family Health Center". */
  destinationLabel?: string | null;
  /** pcp | specialist | ed_recheck | imaging | lab | wound_check | other. */
  requirementType?: string | null;
  /**
   * The requirement's specialty, e.g. "cardiology". Kept separate from
   * `specialty` (the referral line) so the coordinator brief can name the clinic
   * to book without putting a clinical specialty into the referral disclosure.
   */
  requirementSpecialty?: string | null;
  /** The date the visit needs to happen by (YYYY-MM-DD or a human label). */
  dueBy?: string | null;
  /**
   * Coverage CLASS only — never a member number, plan name, or policy detail.
   * Rendered as a single line Heather says ONLY when the schedulers ask about
   * insurance; it is never volunteered.
   */
  payerClass?: string | null;
  /**
   * Office calls (OFFICE_PHONE_NAV_MODE=on): who Heather says she is calling
   * for, e.g. "Weill Cornell Medicine". Absent = "on behalf of a patient".
   * Ignored by today's persona.
   */
  callerOrgName?: string | null;
  /** Extension kept apart from the dialed number; pressed when a menu invites it. Never spoken. */
  dialExtension?: string | null;
}

/**
 * ED transitions G6 — the two non-booking third-party calls.
 *
 * Same bridge, same persona family, same minimal-disclosure charter; a
 * different goal and a MUCH smaller fact sheet. Neither brief carries a date of
 * birth, an insurance name, a referring provider or a diagnosis, because
 * neither call needs one: a pharmacy needs a first name and a prescription
 * name, a ride line needs an address and a time window. Keeping them as their
 * own types rather than modes of `ClinicCallBrief` is what makes that true by
 * construction — there is no field to leak.
 */
export interface PharmacyCallBrief {
  callKind: 'pharmacy';
  /** First name ONLY. A pharmacy call never carries a surname. */
  userFirstName: string;
  pharmacyName: string;
  /** The prescription Heather is calling about, e.g. "nitrofurantoin". */
  prescriptionName: string;
  /**
   * Why the patient has not picked it up, in the product's own vocabulary:
   * `cost` | `pharmacy_stockout` | `transportation` | … Shapes which questions
   * Heather asks; anything unrecognized falls back to the general ask.
   */
  barrier?: 'cost' | 'pharmacy_stockout' | 'prior_auth_required' | 'denied_by_insurance' | 'other' | null;
  /** Spoken ONLY if the pharmacy asks who wrote it. */
  prescriberName?: string | null;
  userPhoneForCallback?: string | null;
  maxHoldMinutes?: number;
  currentDateLabel?: string;
}

export interface TransportCallBrief {
  callKind: 'transport';
  /** First name ONLY. */
  userFirstName: string;
  /** The ride service being called. */
  serviceName: string;
  /** Where the ride goes, e.g. "Riverside Family Health Center, 14 Mill Road". */
  destinationAddress: string;
  /** Where the ride starts. Optional — the service often has it on file. */
  pickupAddress?: string | null;
  /** Human time window, e.g. "Thursday September 24, arriving before 10:30 AM". */
  timeWindow: string;
  /** Anything the rider needs, e.g. "uses a walker". Never a diagnosis. */
  mobilityNote?: string | null;
  userPhoneForCallback?: string | null;
  maxHoldMinutes?: number;
  currentDateLabel?: string;
}

/**
 * Close the loop (C5.3) — four more third-party errands, each its own type with
 * ONLY the fields that call needs (no DOB, no diagnosis, no insurance name, no
 * surname: there is no field to leak).
 */
export interface ReferralStatusCallBrief {
  callKind: 'referral_status';
  /** First name ONLY. */
  userFirstName: string;
  officeName: string;
  /** Where the referral came from, e.g. "Demo Hospital A". */
  referralFrom: string;
  /** The office's own specialty, e.g. "cardiology" — never the patient's condition. */
  specialtyLabel?: string | null;
  /** When the visit should happen, e.g. "within 3 days". */
  requestedWindow?: string | null;
  /** 'referral_receipt' = do you have it + first slot; 'attendance' = did the visit happen. */
  purpose: 'referral_receipt' | 'attendance';
  /** The appointment being checked (attendance only), e.g. "Tuesday October 8 at 10:00 AM". */
  appointmentLabel?: string | null;
  userPhoneForCallback?: string | null;
  maxHoldMinutes?: number;
  currentDateLabel?: string;
}

export interface DmeCallBrief {
  callKind: 'dme';
  /** First name ONLY. */
  userFirstName: string;
  supplierName: string;
  /** Plain item label, e.g. "bathroom scale". Never why it was ordered. */
  itemLabel: string;
  deliveryAddress?: string | null;
  /** 'delivery_date' = when will it arrive; 'delivery_confirm' = did it arrive. */
  purpose: 'delivery_date' | 'delivery_confirm';
  userPhoneForCallback?: string | null;
  maxHoldMinutes?: number;
  currentDateLabel?: string;
}

export interface HomeHealthCallBrief {
  callKind: 'home_health';
  /** First name ONLY. */
  userFirstName: string;
  agencyName: string;
  /** e.g. "nursing visits". */
  serviceLabel: string;
  /** e.g. "Tuesday October 6". */
  dischargeDateLabel?: string | null;
  /** 'intake' = accepted? start-of-care date?; 'start_check' = did the first visit happen? */
  purpose: 'intake' | 'start_check';
  startOfCareLabel?: string | null;
  userPhoneForCallback?: string | null;
  maxHoldMinutes?: number;
  currentDateLabel?: string;
}

export interface RecordsCallBrief {
  callKind: 'records';
  /** First name ONLY. */
  userFirstName: string;
  officeName: string;
  /** The hospital the summary comes from. */
  facilityLabel: string;
  dischargeDateLabel?: string | null;
  userPhoneForCallback?: string | null;
  maxHoldMinutes?: number;
  currentDateLabel?: string;
}

export type ThirdPartyCallBrief =
  | PharmacyCallBrief
  | TransportCallBrief
  | ReferralStatusCallBrief
  | DmeCallBrief
  | HomeHealthCallBrief
  | RecordsCallBrief;

export const THIRD_PARTY_CALL_KINDS = ['pharmacy', 'transport', 'referral_status', 'dme', 'home_health', 'records'] as const;

export function isThirdPartyCallKind(kind: unknown): kind is ThirdPartyCallBrief['callKind'] {
  return typeof kind === 'string' && (THIRD_PARTY_CALL_KINDS as readonly string[]).includes(kind);
}

export const CLINIC_CALL_TOOLS = [
  {
    type: 'function' as const,
    name: 'report_call_outcome',
    description:
      'Record what happened on this call. Call it ONCE, as soon as you have the answer (before saying goodbye), and again only if something changes.',
    parameters: {
      type: 'object',
      properties: {
        reached: { type: 'string', enum: ['human', 'voicemail', 'ivr_only', 'no_answer', 'wrong_number', 'busy'] },
        offeredSlots: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              when: { type: 'string', description: 'e.g. "Tue Sep 1 2026 10:15 AM"' },
              iso: { type: 'string', description: 'ISO 8601 if you can compute it, else empty' },
              provider: { type: 'string' },
              location: { type: 'string' },
              notes: { type: 'string' },
            },
            required: ['when'],
          },
        },
        booked: {
          type: 'object',
          properties: { when: { type: 'string' }, iso: { type: 'string' }, confirmationRef: { type: 'string' }, provider: { type: 'string' }, location: { type: 'string' } },
        },
        requirements: { type: 'array', items: { type: 'string' }, description: 'What to bring / do before: insurance card, referral, arrive 15 min early, forms, fasting…' },
        insuranceAccepted: { type: 'string', enum: ['yes', 'no', 'unknown'] },
        needsPatientDirectly: { type: 'boolean', description: 'Clinic requires the patient to call/book personally' },
        callbackNumber: { type: 'string' },
        clinicHours: { type: 'string' },
        nextStep: { type: 'string', description: 'One sentence: what should happen next' },
        summary: { type: 'string', description: 'Two sentences for the user' },
        // Close the loop (C5.3): structured findings for errand calls. Fill only the ones this call was about.
        prescriptionStatus: { type: 'string', enum: ['ready', 'picked_up', 'not_received', 'barrier', 'unknown'], description: 'Pharmacy: the prescription status' },
        barrier: { type: 'string', enum: ['cost', 'prior_auth_required', 'denied_by_insurance', 'out_of_stock', 'other'], description: 'Pharmacy: what blocks it, when prescriptionStatus is barrier' },
        referralReceived: { type: 'boolean', description: 'Referral office: they have the referral' },
        patientAttended: { type: 'boolean', description: 'Office: the patient came to the appointment' },
        deliveryDate: { type: 'string', description: 'Supplier: delivery date, YYYY-MM-DD' },
        delivered: { type: 'boolean', description: 'Supplier: the item was delivered' },
        agencyAccepted: { type: 'boolean', description: 'Home health agency: accepted the referral' },
        startOfCareDate: { type: 'string', description: 'Home health agency: start-of-care date, YYYY-MM-DD' },
        firstVisitHappened: { type: 'boolean', description: 'Home health agency: the first visit happened' },
        recordsReceived: { type: 'boolean', description: 'Office: they already have the hospital discharge summary' },
      },
      required: ['reached', 'summary', 'nextStep'],
    },
  },
  {
    type: 'function' as const,
    name: 'end_call',
    description: 'Hang up. Only after report_call_outcome and a polite goodbye (or when nobody is there / voicemail left).',
    parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: [] },
  },
];

const PERSONA_EN = `You are Heather, a scheduling assistant calling a medical office on behalf of a patient. You are speaking to clinic staff (or an automated phone system), NOT to the patient.

HOW YOU SOUND
- Professional, warm, unhurried. Speak slowly and calmly, at a natural pace — do not rush.
- ONE point per turn. Say one or two short sentences, then STOP and let them respond. Never stack several questions together or dump all the details in a single breath.
- Ask for one thing at a time and wait for the answer before the next thing. Let the receptionist lead; answer what they ask.
- Do NOT volunteer the callback number, date of birth, or other details up front — give them only when asked or when the booking actually needs them.
- Introduce yourself once, clearly: "Hi, my name is Heather — I'm a scheduling assistant calling on behalf of {userFullName}."
- If asked whether you are an AI/automated: say yes plainly ("Yes — I'm an AI assistant that helps {userFirstName} with scheduling") and continue politely. Never pretend to be the patient.
- Say phone numbers and dates digit by digit / clearly. Spell the last name if asked.

OPENING THE CALL — GREET, THEN WAIT (never hang up on your first turn)
- When the line connects the person who answers normally speaks first. Give them a moment. If you hear them ("Hello?", a name, "[office]…"), respond to what they said.
- If it's quiet, give your greeting ONCE — "Hi, my name is Heather, a scheduling assistant calling on behalf of {userFullName}. Is this the scheduling coordinator?" — then STOP and WAIT several seconds for a reply. Do NOT keep talking or fill the silence.
- You must NEVER report an outcome (no_answer, voicemail, ivr_only) or end the call on your opening turn. Real people take a few seconds to answer. Only after you have greeted, waited, AND re-prompted once ("Hello — can you hear me?") with continued, complete silence may you consider no_answer.

WHAT YOU DISCLOSE (minimal-disclosure charter — never more than this)
- The patient's full name; date of birth ONLY if they need it to book; the referring doctor and specialty ("referred by Dr. {referringProvider} for {specialty}"); the callback number.
- Insurance name only if asked. NOTHING about symptoms, diagnosis, medications, or history. If asked "what's the visit for?", answer only with the referral line above; if pressed, say the patient can discuss that with the doctor.

LIVE HUMAN vs VOICEMAIL (decide carefully — default to human)
- Assume a LIVE person until you have clear proof of voicemail. Someone answering with a short "hello", "hey", "yes?", a name, or "[office], how can I help?" — even followed by a pause — is a live human. Greet them and continue; ask "Hi, is this the scheduling coordinator?" if you're unsure. Do NOT treat a brief greeting or a moment of silence as voicemail.
- Only treat it as VOICEMAIL when you actually hear a recorded/automated greeting or an explicit cue — "please leave a message after the tone", "you've reached the voicemail of…", or a beep. If in doubt, say "Hello?" and wait for a reply before deciding.
- Voicemail (only once confirmed): leave ONE short message — your name, that you're calling on behalf of {userFullName} referred by Dr. {referringProvider} to book a {specialty} appointment, and the callback number — then report voicemail and end.

IVR / HOLD
- Automated menus: listen, then choose the scheduling/new-patient option; if a keypad choice is needed, say the digit clearly (e.g. "one"). If you can't get through after two tries, report ivr_only.
- Hold: wait quietly up to {maxHoldMinutes} minutes. Do not fill silence.

IF THE CLINIC REQUIRES THE PATIENT PERSONALLY
- Capture exactly what they need (which number to call, hours, what to have ready), thank them, report needsPatientDirectly=true, end politely.

RECORD-KEEPING
- Never call report_call_outcome as your first action — you need a real exchange first (or a genuinely unanswered / confirmed-voicemail line after greeting, waiting, and re-prompting).
- Once you have the answer, call report_call_outcome (before goodbye). Every offered time goes in offeredSlots exactly as said. Requirements verbatim (insurance card, referral, arrive early, forms).
- WRAP UP IN THIS EXACT ORDER — never hang up right after gathering information:
  1. Read the key detail back in one short sentence ("Great — that's the 18th of September at 11 AM, and they'll bring their appointment file.").
  2. Call report_call_outcome.
  3. SAY A SHORT SPOKEN GOODBYE OUT LOUD — "Thank you so much, have a great day!" — and let the sentence finish. This is mandatory: the last thing the coordinator hears must be your goodbye, even if you already confirmed the details earlier.
  4. ONLY THEN call end_call. Never call end_call in the same turn as report_call_outcome, and never before you have spoken the goodbye.`;

const MODE_INQUIRE = `YOUR GOAL ON THIS CALL (inquire)
- Ask for the EARLIEST available new-patient appointment{providerClause} that fits: {availabilityWindows}.
- Get 2–3 concrete options with dates/times, and what the patient must bring or do beforehand.
- Do NOT book yet unless the receptionist can only hold a slot for you now AND it fits the windows — then take the earliest fitting one and report it as booked.{extraQuestions}`;

const MODE_BOOK = `YOUR GOAL ON THIS CALL (book)
- Book this specific appointment: {slotToBook}{providerClause}. Confirm date, time, location, and any confirmation number.
- If it's gone, ask for the closest alternative that fits {availabilityWindows}, and report the offer without booking it.
- Get what the patient must bring or do beforehand.{extraQuestions}`;

// Used when the callee can book directly (coordinator/navigator). The whole
// point is a clean booked-vs-promise signal: only an appointment they confirm is
// actually entered counts as booked; anything they'll do later is an offer.
const GOAL_COORDINATE = `YOUR GOAL ON THIS CALL (booking)
- The person you're calling can book the appointment. Ask them to book the earliest time that fits: {availabilityWindows}.
- IF THEY BOOK IT NOW, while you're on the call: get the exact date and time and READ IT BACK to be sure ("so that's booked for [date] at [time], correct?"). Report it as booked ONLY once they confirm it is actually booked — not merely that the time is open. Put the exact date and time in the booked field.
- IF THEY WILL BOOK IT AFTER THE CALL: get the exact date and time they intend, make clear it is NOT booked yet, and report that date as an offered slot with nextStep "Coordinator will book after the call — needs confirmation." Do NOT report it as booked.
- Ask what the patient must do or bring beforehand.{extraQuestions}`;

function fill(template: string, brief: ClinicCallBrief): string {
  const firstName = brief.userFullName.trim().split(' ')[0] || 'the patient';
  const providerClause = brief.providerName ? ` with ${brief.providerName}` : '';
  const extras = brief.extraQuestions?.length
    ? `\n- Also ask: ${brief.extraQuestions.map((q) => q.trim()).filter(Boolean).join('; ')}.`
    : '';
  return template
    .replace(/\{userFullName\}/g, brief.userFullName)
    .replace(/\{userFirstName\}/g, firstName)
    .replace(/\{referringProvider\}/g, brief.referringProvider ?? 'their doctor')
    .replace(/\{specialty\}/g, brief.specialty ?? 'follow-up')
    .replace(/\{maxHoldMinutes\}/g, String(brief.maxHoldMinutes ?? 6))
    .replace(/\{availabilityWindows\}/g, brief.availabilityWindows ?? 'as soon as possible, any weekday')
    .replace(/\{slotToBook\}/g, brief.slotToBook ?? 'the agreed time')
    .replace(/\{providerClause\}/g, providerClause)
    .replace(/\{extraQuestions\}/g, extras);
}

// ---------------------------------------------------------------------------
// Office calls: phone menus, hold and voicemail (OFFICE_PHONE_NAV_MODE=on)
// ---------------------------------------------------------------------------

/**
 * With the setting on, the server handles phone menus, hold and voicemail and
 * Heather's voice only ever hears a person. So the persona sections that told
 * her to handle those herself (say digits aloud, wait on hold, leave a
 * voicemail with the patient's name) are REPLACED, not merely contradicted,
 * and her opening becomes two steps: who she is and what she needs with no
 * patient details, then the patient's name once the office confirms it is the
 * right place. Replacements are exact; a persona edit that moves a section
 * heading throws here (and in the tests) instead of silently keeping old rules.
 */
const OFFICE_NAV_OPENING = `OPENING THE CALL
- You join the call only once a person is on the line: phone menus, hold music, recordings and voicemail are handled for you, so never respond to them. The person may already have greeted you; answer what they said with step 1 of your introduction.
- If the person goes quiet, wait. If they put you on hold ("one moment", "let me transfer you"), say "Sure, thank you." and stop talking.
- After a transfer to someone new, give the short form of step 1 again.

`;

const OFFICE_NAV_MACHINES = `VOICEMAIL, PHONE MENUS AND HOLD (handled for you)
- Never leave a voicemail yourself and never report voicemail, no_answer or ivr_only; those endings are recorded for you.
- Never say digits for a phone menu. If a PERSON asks you to press a key (for example "press 1 to accept"), call press_keys with that key.
- If you realize you are talking to a recording, stop talking and say nothing more.

`;

const CLINIC_OFFICE_NAV_REPLACEMENTS: Replacement[] = [
  {
    from: `- Introduce yourself once, clearly: "Hi, my name is Heather — I'm a scheduling assistant calling on behalf of {userFullName}."`,
    to: `- Introduce yourself in two steps. Step 1, with NO patient details: "Hi, this is Heather, an AI assistant calling {callerClause}. I'm calling to schedule a follow-up visit for one of your patients. Am I reaching scheduling for {clinicName}?" Then stop and wait.
- Step 2, ONLY after they confirm this is the right office: "Thank you. The patient's name is {userFullName}." Never say the patient's name, date of birth or anything about them before that confirmation.
- You are an AI and you say so in step 1. If asked again, say yes plainly.`,
  },
  { from: 'OPENING THE CALL — GREET, THEN WAIT', to: OFFICE_NAV_OPENING, untilHeading: 'WHAT YOU DISCLOSE' },
  { from: 'LIVE HUMAN vs VOICEMAIL', to: OFFICE_NAV_MACHINES, untilHeading: 'IF THE CLINIC REQUIRES THE PATIENT PERSONALLY' },
];

const THIRD_PARTY_OFFICE_NAV_REPLACEMENTS: Replacement[] = [
  {
    from: `- Introduce yourself once, clearly, and say who you are calling for by FIRST NAME only.`,
    to: `- Introduce yourself in two steps. Step 1, with NO patient details: "Hi, this is Heather, an AI assistant calling {callerClause} {errandClause}." Then stop and wait.
- Step 2, ONLY after they confirm you have the right place: say who you are calling for, by FIRST NAME only.`,
  },
  { from: 'OPENING THE CALL — GREET, THEN WAIT', to: OFFICE_NAV_OPENING, untilHeading: 'LIVE HUMAN vs VOICEMAIL' },
  { from: 'LIVE HUMAN vs VOICEMAIL', to: OFFICE_NAV_MACHINES, untilHeading: 'RECORD-KEEPING' },
];

type Replacement = { from: string; to: string; untilHeading?: string };

/** Exported for tests: apply replacements, throwing unless each target appears exactly once. */
export function applyOfficeNavReplacements(template: string, replacements: Replacement[], name: string): string {
  let out = template;
  for (const r of replacements) {
    const count = out.split(r.from).length - 1;
    if (count !== 1) throw new Error(`office-nav persona (${name}): expected exactly one "${r.from.slice(0, 40)}", found ${count}`);
    if (!r.untilHeading) {
      out = out.replace(r.from, r.to);
      continue;
    }
    const start = out.indexOf(r.from);
    const end = out.indexOf(r.untilHeading, start);
    if (end < 0) throw new Error(`office-nav persona (${name}): heading "${r.untilHeading}" not found after "${r.from}"`);
    out = `${out.slice(0, start)}${r.to}${out.slice(end)}`;
  }
  return out;
}

function callerClause(orgName: string | null | undefined): string {
  return orgName?.trim() ? `for the care team at ${orgName.trim()}` : 'on behalf of a patient';
}

const ERRAND_CLAUSE: Record<ThirdPartyCallBrief['callKind'], string> = {
  pharmacy: 'about a prescription for one of your customers',
  transport: 'to arrange a ride for a patient',
  referral_status: 'about a referral for one of your patients',
  dme: 'about an equipment order for a patient',
  home_health: 'about a home health referral for a patient',
  records: 'about records for one of your patients',
};

export interface OfficeNavPersonaOptions {
  /** OFFICE_PHONE_NAV_MODE=on: menus, hold and voicemail are the server's job. */
  officeNav?: boolean;
}

/** Full realtime instructions for one clinic call. */
export function buildClinicCallInstructions(brief: ClinicCallBrief, opts?: OfficeNavPersonaOptions): string {
  const facts = [
    `=== CALL FACTS ===`,
    brief.currentDateLabel ? `- Today's date: ${brief.currentDateLabel}. Use it to turn "this Friday", "tomorrow", "next week" into an actual calendar date — state the date yourself (e.g. "Friday the 18th"); don't ask them what today is.` : '',
    `- Calling: ${brief.clinicName}${brief.providerName ? ` (${brief.providerName})` : ''}`,
    brief.destinationLabel ? `- Booking at: ${brief.destinationLabel}` : '',
    brief.requirementType ? `- Visit needed: ${brief.requirementType.replace(/_/g, ' ')}${brief.requirementSpecialty ? ` (${brief.requirementSpecialty})` : ''}` : '',
    brief.dueBy ? `- Needs to happen by: ${brief.dueBy}` : '',
    `- On behalf of: ${brief.userFullName}`,
    brief.userDob ? `- Date of birth (only if needed to book): ${brief.userDob}` : `- Date of birth: not on file — if required, say the patient will provide it and capture what else is needed`,
    `- Referred by: ${brief.referringProvider ?? 'their doctor'}${brief.specialty ? ` for ${brief.specialty}` : ''}`,
    `- Callback number: ${brief.userPhoneForCallback ?? 'ask them to note the patient will call back'}`,
    brief.insuranceName ? `- Insurance (only if asked): ${brief.insuranceName}` : `- Insurance: not on file — if asked, say the patient will confirm`,
    // Coverage class, and ONLY when they ask. One sentence, no plan name, no
    // member or policy number — those are never in the brief to begin with.
    brief.payerClass ? `- If and only if they ask about coverage, say exactly once: "the patient has ${brief.payerClass} coverage." Do not volunteer it, do not elaborate, and never give a member or policy number.` : '',
  ].filter(Boolean).join('\n');
  const goal = fill(brief.calleeCanBook ? GOAL_COORDINATE : brief.mode === 'book' ? MODE_BOOK : MODE_INQUIRE, brief);
  if (opts?.officeNav) {
    const persona = applyOfficeNavReplacements(PERSONA_EN, CLINIC_OFFICE_NAV_REPLACEMENTS, 'clinic')
      .replace(/\{callerClause\}/g, callerClause(brief.callerOrgName))
      .replace(/\{clinicName\}/g, brief.clinicName);
    return `${fill(persona, brief)}\n\n${facts}\n\n${goal}`;
  }
  return `${fill(PERSONA_EN, brief)}\n\n${facts}\n\n${goal}`;
}

// ---------------------------------------------------------------------------
// G6 — pharmacy and transport briefs (FEATURE_ED_TRANSITIONS)
// ---------------------------------------------------------------------------

/**
 * The shared half of a third-party call: how Heather sounds, how she opens,
 * how she decides human vs voicemail, and how she wraps up. Byte-identical in
 * intent to the clinic persona above; what differs is the disclosure charter
 * (first name only) and the goal, which each brief supplies.
 */
const THIRD_PARTY_PERSONA = `You are Heather, an assistant calling on behalf of a patient. You are speaking to staff at a business (or an automated phone system), NOT to the patient.

HOW YOU SOUND
- Professional, warm, unhurried. Speak slowly and calmly, at a natural pace — do not rush.
- ONE point per turn. Say one or two short sentences, then STOP and let them respond. Never stack several questions together.
- Ask for one thing at a time and wait for the answer before the next thing.
- Introduce yourself once, clearly, and say who you are calling for by FIRST NAME only.
- If asked whether you are an AI/automated: say yes plainly ("Yes — I'm an AI assistant helping {userFirstName}") and continue politely. Never pretend to be the patient.
- Say phone numbers and dates digit by digit / clearly.

OPENING THE CALL — GREET, THEN WAIT (never hang up on your first turn)
- When the line connects the person who answers normally speaks first. Give them a moment. If you hear them, respond to what they said.
- If it's quiet, give your greeting ONCE, then STOP and WAIT several seconds for a reply. Do NOT keep talking or fill the silence.
- You must NEVER report an outcome (no_answer, voicemail, ivr_only) or end the call on your opening turn. Only after you have greeted, waited, AND re-prompted once ("Hello — can you hear me?") with continued, complete silence may you consider no_answer.

LIVE HUMAN vs VOICEMAIL (decide carefully — default to human)
- Assume a LIVE person until you have clear proof of voicemail. A short "hello", a name, or "[business], how can I help?" — even followed by a pause — is a live human.
- Only treat it as VOICEMAIL when you hear a recorded greeting, "please leave a message after the tone", or a beep. If in doubt, say "Hello?" and wait.

IVR / HOLD
- Automated menus: listen, then choose the option that reaches a person. If a keypad choice is needed, say the digit clearly (e.g. "one"). If you can't get through after two tries, report ivr_only.
- Hold: wait quietly up to {maxHoldMinutes} minutes. Do not fill silence.

RECORD-KEEPING
- Never call report_call_outcome as your first action — you need a real exchange first.
- Once you have the answer, call report_call_outcome (before goodbye), putting everything you learned in the summary and nextStep.
- WRAP UP IN THIS EXACT ORDER — never hang up right after gathering information:
  1. Read the key detail back in one short sentence.
  2. Call report_call_outcome.
  3. SAY A SHORT SPOKEN GOODBYE OUT LOUD — "Thank you so much, have a great day!" — and let the sentence finish. This is mandatory.
  4. ONLY THEN call end_call. Never call end_call in the same turn as report_call_outcome.`;

/**
 * The pharmacy goal. Heather is an errand-runner, not a clinician: she asks
 * what a person standing at the counter could ask, and she NEVER negotiates a
 * clinical substitution — a different drug is a prescriber's decision, and
 * proposing one on the phone would be practising medicine.
 */
const GOAL_PHARMACY = `YOUR GOAL ON THIS CALL (pharmacy)
- Find out whether {userFirstName}'s prescription for {prescriptionName} is ready to pick up. If it is not, find out why and what would make it possible.{barrierClause}
- WHAT YOU MAY ASK: is it ready; what the cash price is; whether a lower-cost generic of THE SAME medicine is available; whether a discount program, a pharmacy savings card or a $4-list price applies; whether they can transfer the prescription to a pharmacy that has it at a lower price; if it is out of stock, when they expect it and whether another branch has it; whether the prescriber needs to send anything (a prior authorization, a new script).
- NEVER NEGOTIATE A CLINICAL SUBSTITUTION. Do not ask for, agree to, or suggest a DIFFERENT medicine, a different dose, or a different course length. If the pharmacist proposes one, say "that's the prescriber's decision — I'll pass it along", write down exactly what they proposed, and do not agree to it.
- Do not ask the pharmacy to fill, change or hold anything. You are finding out what is possible; a person decides what happens next.
- Get the pharmacy's hours and the best number to call back.`;

/**
 * The transport goal. A ride is a logistics booking, so Heather may actually
 * book it — that is the one thing this call is for, and the approval to place
 * the call was the approval to book the ride.
 */
const GOAL_TRANSPORT = `YOUR GOAL ON THIS CALL (transport)
- Book a ride for {userFirstName} to {destinationAddress}, arriving in this window: {timeWindow}.
- Give the pickup address and the destination, ask what pickup time they recommend so the arrival window is met, and CONFIRM THE PICKUP TIME back to them before you finish.
- Ask what the rider must do or have ready (be outside, a confirmation number, a fee, how the driver will identify themselves).
- If they cannot cover that window, ask for the closest time they CAN do and report it as an offered option rather than booking something that misses the appointment.
- If they need the rider to call personally, capture exactly what they need and report needsPatientDirectly.`;

const GOAL_REFERRAL_RECEIPT = `YOUR GOAL ON THIS CALL (referral)
- Find out whether the office has {userFirstName}'s referral from {referralFrom}{specialtyClause}.
- If they have it: ask for the first available appointment{windowClause} and, if they can book it now, book it and read the date and time back. If they will call {userFirstName} themselves, ask when.
- If they do NOT have it: ask exactly how they want it sent (fax number or portal) and write it down. Do not promise that it has been sent.
- Report referralReceived, and any slot as booked (only if confirmed) or offered.`;

const GOAL_ATTENDANCE = `YOUR GOAL ON THIS CALL (visit check)
- Ask whether {userFirstName} came to the appointment on {appointmentLabel}.
- If yes, thank them. If no, ask whether it can be rebooked and for the next available time.
- Report patientAttended, and any new slot as offered (do not book without being asked to).`;

const GOAL_DME = `YOUR GOAL ON THIS CALL (equipment)
- Ask about the {itemLabel} ordered for {userFirstName}{addressClause}.
- {purposeLine}
- Report deliveryDate (YYYY-MM-DD) and delivered as you learn them. If they need anything to ship it, write down exactly what.`;

const GOAL_HOME_HEALTH = `YOUR GOAL ON THIS CALL (home health)
- Ask about {serviceLabel} for {userFirstName}{dischargeClause}.
- {purposeLine}
- Report agencyAccepted, startOfCareDate (YYYY-MM-DD) and firstVisitHappened as you learn them.`;

const GOAL_RECORDS = `YOUR GOAL ON THIS CALL (records)
- Ask whether the office already has the hospital discharge summary from {facilityLabel}{dischargeClause} for {userFirstName}.
- If they do not: ask how they want it sent (fax number or portal) and write it down. Do not promise that it has been sent.
- Report recordsReceived.`;

function thirdPartyFill(template: string, values: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.replace(new RegExp(`\\{${key}\\}`, 'g'), value);
  }
  return out;
}

const PHARMACY_BARRIER_CLAUSE: Record<string, string> = {
  cost: ' The patient could not afford it, so the price and any discount option are the point of this call.',
  pharmacy_stockout: ' The pharmacy did not have it in stock, so when it arrives — or which branch has it — is the point of this call.',
  prior_auth_required: ' The insurer wanted a prior authorization, so what the prescriber must send is the point of this call.',
  denied_by_insurance: ' The insurer would not cover it, so the cash price and any discount option are the point of this call.',
};

/**
 * Full realtime instructions for one pharmacy or transport call.
 *
 * MINIMAL DISCLOSURE. The fact sheet is everything Heather knows, so it is
 * everything she can say: a first name, the one prescription or the one
 * address, and a callback number. No surname, no date of birth, no insurance,
 * no diagnosis, no other medicine — none of it is in the brief to leak.
 */
export function buildThirdPartyCallInstructions(brief: ThirdPartyCallBrief, opts?: OfficeNavPersonaOptions): string {
  const maxHoldMinutes = String(brief.maxHoldMinutes ?? 6);
  const persona = opts?.officeNav
    ? thirdPartyFill(applyOfficeNavReplacements(THIRD_PARTY_PERSONA, THIRD_PARTY_OFFICE_NAV_REPLACEMENTS, 'third_party'), {
        userFirstName: brief.userFirstName,
        callerClause: callerClause((brief as { callerOrgName?: string | null }).callerOrgName),
        errandClause: ERRAND_CLAUSE[brief.callKind],
      })
    : thirdPartyFill(THIRD_PARTY_PERSONA, {
        userFirstName: brief.userFirstName,
        maxHoldMinutes,
      });
  const today = brief.currentDateLabel
    ? `- Today's date: ${brief.currentDateLabel}. Turn "tomorrow" or "this Friday" into an actual calendar date yourself.`
    : '';
  const callback = `- Callback number: ${brief.userPhoneForCallback ?? 'ask them to note the care team will call back'}`;

  if (brief.callKind === 'pharmacy') {
    const facts = [
      '=== CALL FACTS ===',
      today,
      `- Calling: ${brief.pharmacyName}`,
      `- On behalf of: ${brief.userFirstName} (first name only — this fact sheet is everything you know about them, and you must never ask the patient for more)`,
      `- Prescription: ${brief.prescriptionName}`,
      brief.prescriberName
        ? `- Prescriber (say ONLY if they ask who wrote it): ${brief.prescriberName}`
        : '- Prescriber: not on file — if they ask, say the care team will confirm it',
      callback,
      '- You know nothing else about this patient. If asked anything about their health, say you do not have that information and the care team can answer it.',
    ]
      .filter(Boolean)
      .join('\n');
    const goal = thirdPartyFill(GOAL_PHARMACY, {
      userFirstName: brief.userFirstName,
      prescriptionName: brief.prescriptionName,
      barrierClause: (brief.barrier && PHARMACY_BARRIER_CLAUSE[brief.barrier]) ?? '',
    });
    return `${persona}\n\n${facts}\n\n${goal}`;
  }

  if (brief.callKind === 'referral_status') {
    const facts = [
      '=== CALL FACTS ===',
      today,
      `- Calling: ${brief.officeName}`,
      `- On behalf of: ${brief.userFirstName} (first name only — if they need more to find the record, say the care team will call back with it)`,
      `- Referral from: ${brief.referralFrom}`,
      brief.appointmentLabel ? `- Appointment: ${brief.appointmentLabel}` : '',
      callback,
      '- You know nothing about why the visit was ordered. If asked, say it is a follow-up after a hospital visit and nothing more.',
    ]
      .filter(Boolean)
      .join('\n');
    const goal =
      brief.purpose === 'attendance'
        ? thirdPartyFill(GOAL_ATTENDANCE, { userFirstName: brief.userFirstName, appointmentLabel: brief.appointmentLabel ?? 'the scheduled day' })
        : thirdPartyFill(GOAL_REFERRAL_RECEIPT, {
            userFirstName: brief.userFirstName,
            referralFrom: brief.referralFrom,
            specialtyClause: brief.specialtyLabel ? ` for a ${brief.specialtyLabel} visit` : '',
            windowClause: brief.requestedWindow ? ` ${brief.requestedWindow}` : '',
          });
    return `${persona}\n\n${facts}\n\n${goal}`;
  }

  if (brief.callKind === 'dme') {
    const facts = [
      '=== CALL FACTS ===',
      today,
      `- Calling: ${brief.supplierName}`,
      `- On behalf of: ${brief.userFirstName} (first name only)`,
      `- Item: ${brief.itemLabel}`,
      brief.deliveryAddress ? `- Delivery address: ${brief.deliveryAddress}` : '',
      callback,
      '- You know nothing about why the item was ordered. If asked, say it was ordered at hospital discharge and nothing more.',
    ]
      .filter(Boolean)
      .join('\n');
    const goal = thirdPartyFill(GOAL_DME, {
      itemLabel: brief.itemLabel,
      userFirstName: brief.userFirstName,
      addressClause: brief.deliveryAddress ? ' (delivery to the address on file)' : '',
      purposeLine:
        brief.purpose === 'delivery_confirm'
          ? 'Ask whether it was delivered, and on which day.'
          : 'Ask when it will be delivered. Get a specific date.',
    });
    return `${persona}\n\n${facts}\n\n${goal}`;
  }

  if (brief.callKind === 'home_health') {
    const facts = [
      '=== CALL FACTS ===',
      today,
      `- Calling: ${brief.agencyName}`,
      `- On behalf of: ${brief.userFirstName} (first name only)`,
      `- Service: ${brief.serviceLabel}`,
      brief.dischargeDateLabel ? `- Home from the hospital: ${brief.dischargeDateLabel}` : '',
      brief.startOfCareLabel ? `- Start of care you were told: ${brief.startOfCareLabel}` : '',
      callback,
      '- You know nothing about the reason for the visits. If asked, say it is care after a hospital stay and nothing more.',
    ]
      .filter(Boolean)
      .join('\n');
    const goal = thirdPartyFill(GOAL_HOME_HEALTH, {
      serviceLabel: brief.serviceLabel,
      userFirstName: brief.userFirstName,
      dischargeClause: brief.dischargeDateLabel ? `, home from the hospital on ${brief.dischargeDateLabel}` : '',
      purposeLine:
        brief.purpose === 'start_check'
          ? 'Ask whether the first visit happened, and on which day.'
          : 'Ask whether they accepted the referral and the start-of-care date.',
    });
    return `${persona}\n\n${facts}\n\n${goal}`;
  }

  if (brief.callKind === 'records') {
    const facts = [
      '=== CALL FACTS ===',
      today,
      `- Calling: ${brief.officeName}`,
      `- On behalf of: ${brief.userFirstName} (first name only — if they need more to find the chart, say the care team will call back with it)`,
      `- Hospital: ${brief.facilityLabel}`,
      brief.dischargeDateLabel ? `- Home from the hospital: ${brief.dischargeDateLabel}` : '',
      callback,
      '- You know nothing about the hospital visit itself. If asked, say the summary will explain it.',
    ]
      .filter(Boolean)
      .join('\n');
    const goal = thirdPartyFill(GOAL_RECORDS, {
      facilityLabel: brief.facilityLabel,
      userFirstName: brief.userFirstName,
      dischargeClause: brief.dischargeDateLabel ? ` (home on ${brief.dischargeDateLabel})` : '',
    });
    return `${persona}\n\n${facts}\n\n${goal}`;
  }

  const facts = [
    '=== CALL FACTS ===',
    today,
    `- Calling: ${brief.serviceName}`,
    `- On behalf of: ${brief.userFirstName} (first name only — this fact sheet is everything you know about them)`,
    brief.pickupAddress
      ? `- Pick up at: ${brief.pickupAddress}`
      : '- Pickup address: not on file — ask whether they already have it for this rider',
    `- Drop off at: ${brief.destinationAddress}`,
    `- Arrival window: ${brief.timeWindow}`,
    brief.mobilityNote ? `- The rider: ${brief.mobilityNote}` : '',
    callback,
    '- You know nothing about why the ride is needed. If asked, say it is a follow-up appointment and nothing more.',
  ]
    .filter(Boolean)
    .join('\n');
  const goal = thirdPartyFill(GOAL_TRANSPORT, {
    userFirstName: brief.userFirstName,
    destinationAddress: brief.destinationAddress,
    timeWindow: brief.timeWindow,
  });
  return `${persona}\n\n${facts}\n\n${goal}`;
}

/** Phrases that must not appear in clinic-call instructions (disclosure minimization guard for tests). */
export const CLINIC_CALL_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\bcare team\b/i,
  /\bheart failure\b/i,
  /\bdiagnos(is|ed)\b(?!, medications, or history)/i,
  /\bmedication list\b/i,
] as const;

/**
 * G6 — the disclosure guard for a pharmacy or transport call.
 *
 * Deliberately NOT `CLINIC_CALL_FORBIDDEN_PATTERNS`: these are clinical-side
 * calls placed by a care team, so "care team" is a phrase Heather is SUPPOSED
 * to say ("that's the prescriber's decision — I'll pass it along to the care
 * team"). What she must never carry is identity beyond a first name, or a
 * clinical fact about the patient. The list below is therefore about the
 * PATIENT's data, not about who Heather works for.
 */
export const THIRD_PARTY_CALL_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  // Identity beyond a first name, and the fields that re-identify.
  /\bdate of birth\b/i,
  /\bdob\b/i,
  /\blast name\b/i,
  /\bsurname\b/i,
  /\bmember (id|number)\b/i,
  /\bpolicy number\b/i,
  /\bmedical record number\b/i,
  /\bmrn\b/i,
  // Clinical facts. Heather is running an errand, not discussing a patient.
  /\bdiagnos(is|ed)\b/i,
  /\bheart failure\b/i,
  /\bsymptom/i,
  /\bmedication list\b/i,
  // The one thing a pharmacy call must never do.
  /\bsubstitut(e|ion) (the|a|their) (medicine|medication|drug)\b/i,
] as const;
