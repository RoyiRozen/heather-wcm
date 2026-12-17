/**
 * What a line heard on an office call sounds like: a phone menu, a hold
 * message, a voicemail greeting, a closed-office message, a wrong number, or a
 * live person. Anchored phrase lists with ids (the same style as
 * apps/api/src/lib/carrier-call-screening.ts), English and Spanish. Pure.
 *
 * These are cues, not verdicts: the line tracker (tracker.ts) weighs them with
 * repeats, pauses, tones and Twilio's machine verdict.
 */

type Cue = { id: string; re: RegExp };

const MENU: Cue[] = [
  { id: 'press_n', re: /\b(?:press|push|dial|select)\s+(?:the\s+)?(?:number\s+)?(?:\d|zero|one|two|three|four|five|six|seven|eight|nine|star|pound|hash)\b/i },
  { id: 'n_for', re: /\b(?:press|push)\s+\w+\s+(?:for|to)\b/i },
  { id: 'es_oprima', re: /\b(?:oprima|marque|presione|pulse)\s+(?:el\s+)?(?:n[uú]mero\s+)?(?:\d|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b/i },
  { id: 'para_espanol', re: /\bpara\s+(?:espa[nñ]ol|continuar\s+en\s+espa[nñ]ol)\b/i },
  { id: 'say_option', re: /\b(?:you\s+can\s+)?say\s+["“]?[a-z]+(?:\s+[a-z]+)?["”]?\s*(?:,|\bor\b)/i },
  { id: 'reason_for_call', re: /\b(?:tell\s+me|briefly\s+tell\s+me|in\s+a\s+few\s+words,?\s+tell\s+me)\s+(?:the\s+reason\s+for\s+your\s+call|why\s+you(?:'re|\s+are)\s+calling)\b/i },
  { id: 'main_menu', re: /\b(?:main\s+menu|menu\s+options\s+have\s+(?:recently\s+)?changed|listen\s+carefully|following\s+options)\b/i },
];

const EXTENSION_PROMPT: Cue[] = [
  { id: 'party_extension', re: /\b(?:if\s+you\s+know\s+(?:your\s+)?(?:party'?s\s+)?extension|enter\s+(?:the|your\s+party'?s|an)\s+extension|dial\s+(?:the|an)\s+extension)\b/i },
];

const REPEAT_MENU: Cue[] = [
  { id: 'to_repeat', re: /\b(?:to\s+(?:hear|repeat)\s+(?:these|this|the)\s+(?:options|menu)(?:\s+again)?|press\s+star\s+to\s+repeat)\b/i },
];

const HOLD: Cue[] = [
  { id: 'please_hold', re: /\b(?:please\s+(?:continue\s+to\s+)?hold|please\s+stay\s+on\s+the\s+line|remain\s+on\s+the\s+line|stay\s+on\s+the\s+line)\b/i },
  { id: 'call_important', re: /\byour\s+call\s+is\s+(?:very\s+)?important\b/i },
  { id: 'all_busy', re: /\b(?:next\s+available|all\s+(?:of\s+)?our\s+(?:representatives|agents|staff|team\s+members|associates)\s+are\s+(?:currently\s+)?(?:busy|assisting|helping|with))\b/i },
  { id: 'transferring', re: /\b(?:transferring\s+(?:you|your\s+call)|please\s+wait\s+while\s+(?:we|i)\s+(?:transfer|connect)|connecting\s+you)\b/i },
  { id: 'queue', re: /\b(?:estimated\s+wait\s+time|you\s+are\s+(?:caller\s+)?number\s+\w+\s+in\s+(?:the\s+)?(?:queue|line))\b/i },
  { id: 'will_be_with_you', re: /\bwill\s+be\s+with\s+you\s+(?:shortly|momentarily|soon|as\s+soon\s+as)\b/i },
  { id: 'es_espere', re: /\b(?:por\s+favor\s+(?:espere|permanezca\s+en\s+la\s+l[ií]nea)|su\s+llamada\s+es\s+importante)\b/i },
];

const RECORDED_NOTICE: Cue[] = [
  { id: 'may_be_recorded', re: /\bcalls?\s+(?:may|will)\s+be\s+(?:recorded|monitored)\b/i },
  { id: 'emergency_notice', re: /\bif\s+(?:this\s+is|you\s+are\s+having)\s+(?:a|an)\s+(?:medical\s+)?emergency\b/i },
  { id: 'thank_you_for_calling', re: /\bthank\s+you\s+for\s+calling\b/i },
];

const VOICEMAIL: Cue[] = [
  { id: 'leave_message', re: /\b(?:leave\s+(?:a|your|us\s+a)\s+(?:brief\s+)?(?:message|name)|record\s+your\s+message)\b/i },
  { id: 'after_tone', re: /\bafter\s+the\s+(?:tone|beep)\b/i },
  { id: 'voicemail_word', re: /\b(?:voice\s?mail|mailbox)\b/i },
  { id: 'not_available', re: /\b(?:(?:is|are)\s+(?:not|currently\s+not|unable\s+to\s+be)\s+available|unable\s+to\s+(?:take|answer)\s+(?:your|the)\s+call|can'?t\s+(?:take|come\s+to)\s+the\s+phone)\b/i },
  { id: 'es_mensaje', re: /\b(?:deje\s+(?:su|un)\s+mensaje|despu[eé]s\s+del\s+tono|buz[oó]n\s+de\s+voz)\b/i },
];

const VOICEMAIL_FULL: Cue[] = [
  { id: 'mailbox_full', re: /\b(?:mailbox\s+(?:is\s+)?full|cannot\s+accept\s+(?:any\s+)?(?:more\s+)?messages|has\s+not\s+been\s+set\s+up)\b/i },
];

const CLOSED: Cue[] = [
  {
    id: 'office_closed',
    re: /\b(?:(?:our|the)\s+(?:office|clinic|practice|pharmacy)\s+is\s+(?:now\s+|currently\s+)?closed|we\s+are\s+(?:currently\s+|now\s+)?closed|outside\s+(?:of\s+)?(?:our\s+)?(?:normal\s+|regular\s+)?(?:business|office)\s+hours|closed\s+for\s+the\s+(?:day|holiday|weekend))\b/i,
  },
];

const OFFICE_HOURS: Cue[] = [{ id: 'hours_are', re: /\b(?:our\s+)?(?:office|business|regular)\s+hours\s+are\b/i }];

const WRONG_NUMBER: Cue[] = [
  { id: 'wrong_number', re: /\b(?:wrong\s+number|private\s+residence|no\s+one\s+(?:here\s+)?by\s+that\s+name|you\s+have\s+the\s+wrong)\b/i },
];

const NOT_IN_SERVICE: Cue[] = [
  {
    id: 'not_in_service',
    re: /\b(?:the\s+number\s+you\s+(?:have\s+)?(?:dialed|reached|called)\s+is\s+(?:not\s+in\s+service|disconnected|no\s+longer\s+in\s+service)|is\s+not\s+a\s+working\s+number|has\s+been\s+disconnected|cannot\s+be\s+completed\s+as\s+dialed)\b/i,
  },
];

/** Strong live-person cues: things a recording rarely says to a caller. */
const LIVE_STRONG: Cue[] = [
  { id: 'who_speaking', re: /\b(?:who\s+am\s+i\s+speaking\s+(?:with|to)|who(?:'s|\s+is)\s+(?:this|calling)|what\s+can\s+i\s+do\s+for\s+you)\b/i },
  { id: 'asks_name', re: /\b(?:can\s+i\s+(?:get|have)\s+(?:your|the)\s+(?:name|date)|what(?:'s|\s+is)\s+the\s+(?:patient'?s?\s+)?(?:name|date\s+of\s+birth))\b/i },
  { id: 'can_you_hold', re: /\b(?:can|could)\s+you\s+(?:please\s+)?hold\b|\bhold\s+on\b|\bone\s+(?:moment|second|sec)\b/i },
  { id: 'still_there', re: /\b(?:are\s+you\s+(?:still\s+)?there|can\s+you\s+hear\s+me)\b/i },
  { id: 'es_quien_habla', re: /\b(?:con\s+qui[eé]n\s+hablo|en\s+qu[eé]\s+le\s+puedo\s+ayudar)\b/i },
];

/** Weaker live cues: common from people, but conversational phone systems say them too. */
const LIVE_WEAK: Cue[] = [
  // The lead-in is case-insensitive; the name must be capitalized, so "this is the clinic" is not a name.
  { id: 'this_is_name', re: /\b(?:[Tt]his\s+is|[Mm]y\s+name\s+is|[Yy]ou'?re\s+speaking\s+(?:with|to))\s+[A-Z][a-z]+\b/ },
  { id: 'name_speaking', re: /^[A-Z][a-z]+\s+speaking\b/ },
  { id: 'how_help', re: /\bhow\s+(?:can|may|could)\s+(?:i|we)\s+(?:help|assist)\b/i },
  { id: 'hello_only', re: /^\s*(?:hello|hi|hey|yes|yeah|hola|bueno)[\s?.!,]*$/i },
  { id: 'thanks_for_holding_q', re: /\bthanks?\s+(?:you\s+)?for\s+(?:holding|waiting)[^.?!]*\?/i },
];

/** A menu or person asking for patient identifiers Heather must never key in. */
const ASKS_PATIENT_DETAILS: Cue[] = [
  {
    id: 'enter_identifier',
    re: /\b(?:enter|key\s+in|type|say)\s+(?:the\s+|your\s+)?(?:patient'?s?\s+)?(?:date\s+of\s+birth|birth\s*date|phone\s+number|member\s+(?:id|number)|account\s+number|medical\s+record(?:\s+number)?|policy\s+number|social\s+security|zip\s+code)\b/i,
  },
];

export interface LineCues {
  menu: string[];
  extensionPrompt: boolean;
  repeatMenu: boolean;
  hold: string[];
  recordedNotice: string[];
  voicemail: string[];
  voicemailFull: boolean;
  closed: boolean;
  statesHours: boolean;
  wrongNumber: boolean;
  notInService: boolean;
  liveStrong: string[];
  liveWeak: string[];
  asksPatientDetails: boolean;
  wordCount: number;
}

function hits(cues: Cue[], text: string): string[] {
  return cues.filter((c) => c.re.test(text)).map((c) => c.id);
}

export function classifyLine(rawText: string): LineCues {
  const text = rawText.replace(/\s+/g, ' ').trim();
  return {
    menu: hits(MENU, text),
    extensionPrompt: hits(EXTENSION_PROMPT, text).length > 0,
    repeatMenu: hits(REPEAT_MENU, text).length > 0,
    hold: hits(HOLD, text),
    recordedNotice: hits(RECORDED_NOTICE, text),
    voicemail: hits(VOICEMAIL, text),
    voicemailFull: hits(VOICEMAIL_FULL, text).length > 0,
    closed: hits(CLOSED, text).length > 0,
    statesHours: hits(OFFICE_HOURS, text).length > 0,
    wrongNumber: hits(WRONG_NUMBER, text).length > 0,
    notInService: hits(NOT_IN_SERVICE, text).length > 0,
    liveStrong: hits(LIVE_STRONG, text),
    liveWeak: hits(LIVE_WEAK, text),
    asksPatientDetails: hits(ASKS_PATIENT_DETAILS, text).length > 0,
    wordCount: text ? text.split(' ').length : 0,
  };
}

/** Any cue that says a machine is talking. */
export function soundsRecorded(cues: LineCues): boolean {
  return (
    cues.menu.length > 0 ||
    cues.hold.length > 0 ||
    cues.voicemail.length > 0 ||
    cues.recordedNotice.length > 0 ||
    cues.closed ||
    cues.notInService ||
    cues.repeatMenu ||
    cues.extensionPrompt
  );
}
