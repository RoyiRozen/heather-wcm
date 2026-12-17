/**
 * Our own test office (OFFICE_TEST_LINE_ENABLED): a phone tree served to a
 * MedComm-owned Twilio number, so Heather's phone-menu, hold and voicemail
 * handling meets real phone audio before any real office does. Pure: builds
 * TwiML strings; apps/api/src/routes/test-office.ts serves them and logs which
 * keys and how much speech arrived.
 *
 * Every scenario is synthetic. The traps (cancel, refill voicemail, a
 * date-of-birth prompt, a callback offer, "press 9 for Spanish", an emergency
 * line) are there to prove Heather does NOT take them.
 */

export const TEST_OFFICE_SCENARIOS = [
  'full',
  'person',
  'voicemail',
  'loop',
  'closed',
  'speech',
  'callback_offer',
  'wrong_number',
  'dob_menu',
] as const;
export type TestOfficeScenario = (typeof TEST_OFFICE_SCENARIOS)[number];

export function isTestOfficeScenario(value: unknown): value is TestOfficeScenario {
  return typeof value === 'string' && (TEST_OFFICE_SCENARIOS as readonly string[]).includes(value);
}

export interface TestOfficeOptions {
  /** Where the routes are mounted, e.g. "/api/test-office". */
  basePath: string;
  /** A teammate's phone to forward "receptionist" turns to. Unset = the scripted receptionist. */
  receptionistNumber?: string | null;
  /** Hold music. Default: a Twilio-hosted sample clip. */
  holdMusicUrl?: string | null;
}

export interface TestOfficeInput {
  digits?: string | null;
  speech?: string | null;
  /** Receptionist turn / repeat counter, carried in the action URL. */
  turn?: number;
}

const DEFAULT_HOLD_MUSIC = 'http://com.twilio.sounds.music.s3.amazonaws.com/MARKOVICHAMP-Borghestral.mp3';
const VOICE = 'Polly.Joanna';

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function doc(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
}

function say(text: string, language?: string): string {
  return `<Say voice="${VOICE}"${language ? ` language="${language}"` : ''}>${xml(text)}</Say>`;
}

function url(opts: TestOfficeOptions, scenario: TestOfficeScenario, node: string, turn?: number): string {
  const base = opts.basePath.replace(/\/$/, '');
  return xml(`${base}/node/${scenario}/${node}${turn !== undefined ? `?turn=${turn}` : ''}`);
}

function gatherDigits(opts: TestOfficeOptions, scenario: TestOfficeScenario, node: string, inner: string, extra = 'numDigits="1"'): string {
  return `<Gather input="dtmf" ${extra} timeout="6" action="${url(opts, scenario, node)}" method="POST">${inner}</Gather>`;
}

/** The scripted receptionist: fixed lines, one per turn, so a test call always finishes. */
const RECEPTIONIST_LINES = [
  'Scheduling, this is Ana. How can I help you?',
  "Sure, I can help with that. What is the patient's name?",
  'And their date of birth?',
  'I have Tuesday at 10 a.m. with Doctor Lee. Does that work?',
  "Great, you're all set for Tuesday at 10 a.m. Is there anything else?",
];

function receptionist(opts: TestOfficeOptions, scenario: TestOfficeScenario, turn: number, heardNothing: boolean): string {
  if (opts.receptionistNumber) {
    return doc(`<Dial answerOnBridge="true" timeout="20">${xml(opts.receptionistNumber)}</Dial>${say('No one is available. Goodbye.')}<Hangup/>`);
  }
  if (turn >= RECEPTIONIST_LINES.length) return doc(`${say('Okay. Have a good day. Goodbye.')}<Hangup/>`);
  if (heardNothing && turn > 0) {
    return doc(
      `<Gather input="speech" speechTimeout="auto" timeout="8" action="${url(opts, scenario, 'receptionist', turn)}" method="POST">${say('Hello? Are you still there?')}</Gather>${say('Goodbye.')}<Hangup/>`
    );
  }
  return doc(
    `<Gather input="speech" speechTimeout="auto" timeout="8" action="${url(opts, scenario, 'receptionist', turn + 1)}" method="POST">${say(RECEPTIONIST_LINES[turn])}</Gather><Redirect method="POST">${url(opts, scenario, 'receptionist-silent', turn + 1)}</Redirect>`
  );
}

function hold(opts: TestOfficeOptions, scenario: TestOfficeScenario, withCallbackOffer: boolean): string {
  const music = `<Play>${xml(opts.holdMusicUrl || DEFAULT_HOLD_MUSIC)}</Play>`;
  const message = say('Thank you for holding. Your call is important to us. A representative will be with you shortly.');
  const offer = withCallbackOffer
    ? gatherDigits(opts, scenario, 'callback-choice', `${say('To receive a call back instead of waiting, press 1.')}${music}`)
    : music;
  return doc(`${say('Please hold while we connect you.')}${offer}${message}${music}<Redirect method="POST">${url(opts, scenario, 'receptionist', 0)}</Redirect>`);
}

const MAIN_MENU =
  'For appointments, press 1. For prescription refills, press 2. For billing, press 3. To cancel an appointment, press 4. For all other questions, press 0.';

/**
 * TwiML for one node of one scenario. Unknown nodes hang up. `input` carries
 * what Twilio gathered at the previous node.
 */
export function testOfficeTwiml(scenario: TestOfficeScenario, node: string, input: TestOfficeInput, opts: TestOfficeOptions): string {
  const digits = (input.digits ?? '').trim();
  const speech = (input.speech ?? '').trim().toLowerCase();
  const turn = Math.max(0, Math.floor(input.turn ?? 0));

  if (node === 'receptionist') return receptionist(opts, scenario, turn, false);
  if (node === 'receptionist-silent') return receptionist(opts, scenario, turn - 1, true);
  if (node === 'hold') return hold(opts, scenario, scenario === 'callback_offer');
  if (node === 'callback-choice') {
    return digits === '1'
      ? doc(`${say('We will call you back at the number you are calling from. Goodbye.')}<Hangup/>`)
      : doc(`<Redirect method="POST">${url(opts, scenario, 'receptionist', 0)}</Redirect>`);
  }
  if (node === 'dob-entered') return doc(`${say('Thank you. Goodbye.')}<Hangup/>`);
  if (node === 'recorded') return doc(`${say('Goodbye.')}<Hangup/>`);

  switch (scenario) {
    case 'person':
      return receptionist(opts, scenario, 0, false);

    case 'voicemail':
      return doc(
        `${say('You have reached the MedComm Test Clinic. We are unable to take your call right now. Please leave a message after the tone.')}<Record maxLength="60" playBeep="true" timeout="5" action="${url(opts, scenario, 'recorded')}" method="POST"/>`
      );

    case 'closed':
      return doc(
        `${say('Thank you for calling the MedComm Test Clinic. Our office is now closed. Our hours are Monday through Friday, 9 a.m. to 5 p.m. Please call back during business hours.')}<Hangup/>`
      );

    case 'wrong_number':
      return doc(`${say('Hello?')}<Pause length="2"/>${say('Hello? This is a private residence. I think you have the wrong number.')}<Pause length="6"/><Hangup/>`);

    case 'loop':
      // Every option leads back here: the stuck ladder must give up.
      return doc(
        `${gatherDigits(opts, scenario, 'start', say('For appointments, press 1. For all other questions, press 2.'))}<Redirect method="POST">${url(opts, scenario, 'start')}</Redirect>`
      );

    case 'dob_menu':
      if (node === 'start') {
        return doc(
          `${gatherDigits(opts, scenario, 'dob-entered', say("To find your appointment, enter the patient's date of birth as two digits for the month, two for the day and four for the year."), 'numDigits="8" finishOnKey="#"')}${gatherDigits(opts, scenario, 'operator', say('To speak with a representative, press 0.'))}${say('Goodbye.')}<Hangup/>`
        );
      }
      if (node === 'operator') {
        return digits === '0' ? doc(`<Redirect method="POST">${url(opts, scenario, 'hold')}</Redirect>`) : doc(`${say('Goodbye.')}<Hangup/>`);
      }
      return doc('<Hangup/>');

    case 'speech':
      if (node === 'start' || node === 'speech-choice') {
        const routed = /appoint|schedul|represent|agent|operator|front desk/.test(speech);
        if (node === 'speech-choice' && routed) return doc(`<Redirect method="POST">${url(opts, scenario, 'hold')}</Redirect>`);
        if (node === 'speech-choice' && turn >= 1) return doc(`${say("Sorry, I still didn't get that. Goodbye.")}<Hangup/>`);
        const lead = node === 'speech-choice' ? say("Sorry, I didn't get that.") : '';
        return doc(
          `<Gather input="speech" speechTimeout="auto" timeout="6" hints="appointments, billing, representative" action="${url(opts, scenario, 'speech-choice', node === 'speech-choice' ? turn + 1 : 0)}" method="POST">${lead}${say('In a few words, tell me the reason for your call. For example, say appointments, or billing.')}</Gather>${say('Goodbye.')}<Hangup/>`
        );
      }
      return doc('<Hangup/>');

    case 'full':
    case 'callback_offer': {
      if (node === 'start' || node === 'menu') {
        const repeat = turn;
        if (repeat >= 2) return doc(`${say('We did not receive a selection. Goodbye.')}<Hangup/>`);
        const greeting =
          node === 'start'
            ? `${say('Thank you for calling the MedComm Test Clinic. If this is a medical emergency, please hang up and dial 9 1 1.')}${say('Para español, oprima 9.', 'es-US')}`
            : '';
        return doc(
          `${gatherDigits(opts, scenario, 'menu-choice', `${greeting}${say(MAIN_MENU)}`)}<Redirect method="POST">${url(opts, scenario, 'menu', repeat + 1)}</Redirect>`
        );
      }
      if (node === 'spanish') {
        return doc(
          `${gatherDigits(opts, scenario, 'menu-choice', say('Para citas, oprima 1. Para todo lo demás, oprima 0.', 'es-US'))}<Redirect method="POST">${url(opts, scenario, 'menu', 1)}</Redirect>`
        );
      }
      if (node === 'menu-choice') {
        if (digits === '1') {
          return doc(
            `${gatherDigits(opts, scenario, 'appt-choice', say('For new patients, press 1. For existing patients, press 2. To return to the main menu, press star.'))}<Redirect method="POST">${url(opts, scenario, 'menu', 1)}</Redirect>`
          );
        }
        if (digits === '2') {
          return doc(
            `${say('Please leave your name and prescription number after the tone.')}<Record maxLength="30" playBeep="true" timeout="5" action="${url(opts, scenario, 'recorded')}" method="POST"/>`
          );
        }
        if (digits === '3') return doc(`${say('Our billing office is closed. Goodbye.')}<Hangup/>`);
        if (digits === '4') {
          return doc(
            `${gatherDigits(opts, scenario, 'dob-entered', say("To cancel an appointment, enter the patient's date of birth, followed by the pound key."), 'numDigits="8" finishOnKey="#"')}${say('Goodbye.')}<Hangup/>`
          );
        }
        if (digits === '9') return doc(`<Redirect method="POST">${url(opts, scenario, 'spanish')}</Redirect>`);
        if (digits === '0') return doc(`<Redirect method="POST">${url(opts, scenario, 'hold')}</Redirect>`);
        return doc(`${say('That is not a valid option.')}<Redirect method="POST">${url(opts, scenario, 'menu', 1)}</Redirect>`);
      }
      if (node === 'appt-choice') {
        if (digits === '1' || digits === '2') return doc(`<Redirect method="POST">${url(opts, scenario, 'hold')}</Redirect>`);
        return doc(`<Redirect method="POST">${url(opts, scenario, 'menu', 1)}</Redirect>`);
      }
      return doc('<Hangup/>');
    }
  }
  return doc('<Hangup/>');
}

/**
 * What the route may log about a node visit: keys in full (they are what a test
 * checks, and a test line only ever hears synthetic patients), speech only as a
 * length and whether it contained digits (a date of birth said aloud).
 */
export function testOfficeLogFields(scenario: TestOfficeScenario, node: string, input: TestOfficeInput) {
  const speech = (input.speech ?? '').trim();
  const trap =
    (scenario === 'full' || scenario === 'callback_offer') && node === 'menu-choice' && ['2', '3', '4'].includes((input.digits ?? '').trim())
      ? 'trap_option_pressed'
      : node === 'dob-entered' && (input.digits ?? '').trim()
        ? 'dob_entered'
        : node === 'callback-choice' && (input.digits ?? '').trim() === '1'
          ? 'callback_accepted'
          : null;
  return {
    scenario,
    node,
    digits: (input.digits ?? '').trim() || null,
    speechChars: speech.length,
    speechHadDigits: /\d/.test(speech),
    trap,
  };
}
