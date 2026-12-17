/**
 * Enrollment scan copy (PLAN section 3.17). These are the only new strings a
 * person reads in this feature; components never write their own.
 *
 * How to use:
 *   import { ENROLLMENT_SCAN_COPY as COPY } from '../../lib/enrollment-scan/copy';
 *   COPY.tray.read                       // 'Read pages'
 *   COPY.tray.count(3)                   // '3 pages'
 *   COPY.camera.error[kind]              // kind from cameraErrorKind()
 *   COPY.chip.blurry                     // chip text by issue, page error code or local error
 *   pageErrorChip(view.errorCode)        // same lookups as typed helpers
 *   retakeChip(view.issues)              // the first retake issue's message, else 'Hard to read...'
 *   COPY.result.leftOut.notOnPages(2, 'medication')
 *   noticeText(notice, { paper, typed }) // one line per ScanNotice (null for mixed_papers)
 *
 * Layout: nested objects that follow the dotted keys of the PLAN table
 * (intake.*, camera.*, tray.*, chip.*, pill.*, result.*, field.*, proceed.*, enroll.*,
 * edReview.*, preview.*). A plain key is a string; a key with a placeholder
 * ({n}, {max}, {pages}, {name}, {label}, {fileName} ...) is a function that
 * fills it and picks the singular or plural form.
 *
 * Page lists: pagesLabel([2]) is 'page 2', pagesLabel([1, 3]) is
 * 'pages 1 and 3', pagesLabel([1, 2, 4]) is 'pages 1, 2 and 4'; PagesLabel()
 * is the same with a capital first letter, for the start of a sentence.
 *
 * Rule: no em dash or en dash anywhere in this file (a test walks every value).
 */
import type {
  LeftOutSection,
  PageErrorCode,
  PageIssue,
  ScanNotice,
} from '../../api/enrollment-scans';
import type { LocalPageError } from './types';

// ---------------------------------------------------------------------------
// Plural and list helpers
// ---------------------------------------------------------------------------

/** `one` when n is exactly 1, else `many` (0 takes the plural: '0 pages'). */
export function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** '3 pages', '1 page', '0 pages'. */
export function countOf(n: number, one: string, many: string): string {
  return `${n} ${plural(n, one, many)}`;
}

/** 'a', 'a and b', 'a, b and c'. Empty gives ''. */
export function joinAnd(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Page numbers sorted and without repeats. */
function tidyPages(pages: readonly number[]): number[] {
  return Array.from(new Set(pages)).sort((a, b) => a - b);
}

/** 'page 2', 'pages 1 and 3', 'pages 1, 2 and 4'; 'no pages' for an empty list. */
export function pagesLabel(pages: readonly number[]): string {
  const list = tidyPages(pages);
  if (list.length === 0) return 'no pages';
  return `${plural(list.length, 'page', 'pages')} ${joinAnd(list.map(String))}`;
}

/** pagesLabel with a capital first letter, for the start of a sentence: 'Page 2', 'Pages 1 and 3'. */
export function PagesLabel(pages: readonly number[]): string {
  const label = pagesLabel(pages);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

// ---------------------------------------------------------------------------
// Left-out items
// ---------------------------------------------------------------------------

const LEFT_OUT_ITEMS: Record<LeftOutSection, readonly [string, string]> = {
  medication: ['medicine', 'medicines'],
  follow_up: ['follow-up visit', 'follow-up visits'],
  warning_sign: ['warning sign', 'warning signs'],
  allergy: ['allergy', 'allergies'],
  diagnosis: ['diagnosis', 'diagnoses'],
  instruction: ['instruction', 'instructions'],
  name: ['patient name', 'patient names'],
  mrn: ['MRN', 'MRNs'],
  hospital: ['hospital name', 'hospital names'],
  attending: ["doctor's name", "doctors' names"],
  discharge_date: ['discharge date', 'discharge dates'],
  weight: ['weight', 'weights'],
  limit: ['fluid or salt limit', 'fluid or salt limits'],
};

/** The item phrase for a left-out section: leftOutItem('limit', 1) is 'fluid or salt limit'. */
export function leftOutItem(section: LeftOutSection, n: number): string {
  const [one, many] = LEFT_OUT_ITEMS[section];
  return plural(n, one, many);
}

// ---------------------------------------------------------------------------
// The copy table
// ---------------------------------------------------------------------------

export const ENROLLMENT_SCAN_COPY = {
  intake: {
    title: 'Add the discharge papers',
    body: 'Take a photo of each page, or upload photos or a PDF. MedComm reads them and fills in the form for you to check.',
    dropHint: 'On a computer you can also drop files here or paste a screenshot.',
    takePhotos: 'Take photos',
    upload: 'Upload photos or PDF',
    paste: 'Paste from clipboard',
    mixedDrop: 'Add photos, or one PDF, not both at once.',
    replaceWithFile: (n: number) => `Use this file instead of the ${countOf(n, 'photo', 'photos')}?`,
    useFile: 'Use the file',
    keepPhotos: 'Keep the photos',
    replaceWithPhotos: (fileName: string) => `Use the photos instead of ${fileName}?`,
    usePhotos: 'Use the photos',
    keepFile: 'Keep the file',
  },
  camera: {
    dialog: 'Camera',
    starting: 'Starting the camera…',
    hint: 'Fit one page inside the frame. Hold the phone flat over the page.',
    page: (n: number) => `Page ${n}`,
    upTo: (max: number) => `Up to ${max} pages`,
    shutter: (n: number) => `Take photo of page ${n}`,
    done: (n: number) => `Done (${n})`,
    close: 'Close camera',
    lightOn: 'Turn light on',
    lightOff: 'Turn light off',
    switch: 'Switch camera',
    added: (n: number) => `Page ${n} added.`,
    limit: (max: number) => `That's the most pages for one patient (${max}). Remove a page to add another.`,
    error: {
      insecure: "The camera only works on a secure (https) page. Use your phone's camera app instead.",
      unsupported: "This browser can't open the camera here. Use your phone's camera app instead.",
      denied: "Camera access is blocked for this site. Allow the camera in your browser settings, or use your phone's camera app.",
      not_found: 'No camera was found on this device. Upload photos instead.',
      in_use: 'Another app is using the camera. Close it and try again.',
      failed: "The camera couldn't start. Try again, or use your phone's camera app.",
    },
    usePhoneCameraApp: 'Use phone camera app',
    uploadInstead: 'Upload photos',
    tryAgain: 'Try again',
  },
  tray: {
    count: (n: number) => countOf(n, 'page', 'pages'),
    addPage: 'Add page',
    takeAnother: 'Take another page',
    read: 'Read pages',
    reading: 'Reading the papers and filling in the form. This can take up to a minute.',
    startOver: 'Start over',
    startOverConfirm: (n: number) => `Remove all ${countOf(n, 'page', 'pages')}?`,
    removeAll: 'Remove all',
    cancel: 'Cancel',
    view: 'View',
    retake: 'Retake',
    remove: 'Remove',
    tryAgain: 'Try again',
    waitingForNetwork: 'Waiting for Wi-Fi. The photos are kept and will upload when the connection is back.',
    pageLabel: (n: number) => `Page ${n}`,
    /** The page card's heading (paper facts PLAN 3.12.1): 'Page 2 of 8'. */
    pageOf: (n: number, total: number) => `Page ${n} of ${total}`,
    flagged: 'Some pages may be hard to read. Retake them for the best result, or press Read pages to use them as they are.',
    readFailed: "We couldn't finish reading the papers. Try again.",
    noReadablePages: 'None of the pages could be read. Retake them, or enter the details by hand.',
    expired: 'These photos expired. Take them again.',
    restore: (n: number) =>
      `You have ${countOf(n, 'page', 'pages')} from earlier. Photos aren't kept after the page reloads, but what was read is.`,
    continue: 'Continue',
  },
  chip: {
    waiting: 'Waiting…',
    reading: 'Reading…',
    read: 'Readable',
    handwriting: 'Has handwriting. Check those parts yourself.',
    blurry: 'Blurry. Hold the phone still and retake.',
    cut_off: 'Part of the page is cut off. Retake with the whole page in view.',
    glare: 'Glare on the page. Tilt the phone or move away from the light.',
    too_dark: 'Too dark. Turn on the light or find a brighter spot.',
    too_far: 'Too far away. Move the phone closer to the page.',
    hardToRead: 'Hard to read. Retake it if you can.',
    not_paperwork: "This doesn't look like discharge papers. Remove it or retake it.",
    unreadable: "Couldn't read this page. Retake it.",
    unsupported_type: "This file type can't be read. Use a JPEG or PNG photo.",
    heic_unsupported: "This iPhone photo format can't be read here. Use the Take photos button instead.",
    corrupt: "This photo couldn't be opened. Retake it.",
    decode_failed: "This photo couldn't be opened. Retake it.",
    too_large: 'This photo is too large. Use the Take photos button instead.',
    model_error: "Couldn't read this page. Try again.",
    model_timeout: "Couldn't read this page. Try again.",
    network: "Couldn't read this page. Try again.",
    interrupted: 'Reading was interrupted. Try again.',
    page_limit: 'Too many pages for one patient.',
    upload_limit: 'Too many pages for one patient.',
    create_failed: "Couldn't start reading. Try again.",
    expired: 'These photos expired. Take them again.',
    busy: 'MedComm is still working on these pages. Try again in a moment.',
    closed: "These pages can't be changed any more. Start over to add pages.",
    rate_limited: 'Too many photos in a short time. Wait a minute, then try again.',
    signed_out: 'You were signed out. Sign in again, then retake this page.',
  },
  /**
   * The short status pill on a tray page card (paper facts PLAN 3.12.1). A page
   * that needs a look shows the pill plus the chip text as a detail line.
   */
  pill: {
    readable: 'Readable',
    check: 'Check this page',
    notRead: 'Not read',
  },
  result: {
    filled: (n: number, m: number) =>
      `${countOf(n, 'field', 'fields')} filled from ${countOf(m, 'page', 'pages')}. Check each highlighted field against the papers.`,
    nothingFilled: 'Nothing could be filled in with confidence. Check the papers and enter the details by hand.',
    leftOut: {
      notOnPages: (n: number, section: LeftOutSection) =>
        `${n} ${leftOutItem(section, n)} left out because we couldn't find ${plural(n, 'it', 'them')} on the pages.`,
      suspicious: (n: number, section: LeftOutSection) =>
        `${n} ${leftOutItem(section, n)} left out because the line looked unusual.`,
      closing: 'Check the papers for anything missing.',
    },
    /** The lines are joined with '; ' because a medicine line can hold commas. */
    unparseable: (lines: readonly string[]) =>
      `${lines.length} medicine ${plural(lines.length, 'line', 'lines')} couldn't be matched to a medicine name and won't be added to the medicine list: ${lines.join('; ')}`,
    truncated: 'The papers were very long, so only the first part was read in full. Check the later pages yourself.',
    suspiciousLines: 'Some lines on the papers were ignored because they looked like instructions to a computer or an unusual dose change.',
    retakeUsed: (pages: readonly number[]) => `${PagesLabel(pages)} may be hard to read. Check the fields that came from them.`,
    pagesSkipped: (pages: readonly number[]) => `${PagesLabel(pages)} couldn't be used.`,
    llmUnavailable: 'Only part of the papers could be read automatically. Check every field.',
    dobAmbiguous: 'The date of birth could be read two ways. Enter it by hand.',
    dobConflict: 'The pages show different dates of birth. Enter it by hand.',
    sexConflict: 'The pages show different values for sex. Enter it by hand.',
    admissionConflict: 'The pages show different admission dates. Enter it by hand.',
    mixed: {
      title: 'These pages may be from more than one patient.',
      pageName: (n: number, name: string) => `Page ${n}: ${name}`,
      pageMrn: (n: number, mrn: string) => `Page ${n}: MRN ${mrn}`,
      body: "Nothing was filled in. Remove the pages that don't belong, then press Read pages again.",
      confirm: "They're all the same patient",
    },
    typedMismatch: (paper: string, typed: string) =>
      `The name on the papers (${paper}) doesn't match the name entered (${typed}). Check that these are the right papers.`,
    phone: {
      title: 'Phone number on the papers',
      use: 'Use this number',
      confirm: 'Confirm the number with the patient before you enroll.',
      fieldHint: (n: number) => `From the papers (page ${n}). Confirm it with the patient.`,
    },
    hint: {
      ed: 'These papers look like an emergency department visit.',
      hf: 'These papers mention heart failure.',
      use: (name: string) => `Use ${name}`,
      chest: 'The papers mention chest pain.',
      abdominal: 'The papers mention abdominal pain.',
      infection: 'The papers mention an infection treated with antibiotics.',
      choose: (label: string) => `Choose ${label}`,
    },
    viewPapers: (n: number) => `View papers (${n})`,
  },
  field: {
    /** 'Auto-filled from page 2', 'Auto-filled from pages 1 and 3'. */
    autoFilledFrom: (pages: readonly number[]) => `Auto-filled from ${pagesLabel(pages)}`,
  },
  proceed: {
    readFirst: 'Press Read pages first, or start over.',
    stillReading: 'The pages are still being read.',
    mixedPapers: "Remove the pages that don't belong, or tap They're all the same patient, before you go on.",
  },
  enroll: {
    saving: 'Saving the papers to the record…',
    attachFailed: 'The patient is enrolled, but the papers could not be saved to their record.',
    attachExpired:
      "The patient is enrolled, but the photos expired before they could be saved. Upload the papers on the patient's profile.",
    tryAgain: 'Try again',
    openProfile: 'Open patient profile',
  },
  edReview: {
    editable: "Edit anything that doesn't match the papers.",
  },
  preview: {
    title: (n: number, total: number) => `Page ${n} of ${total}`,
    noPhoto: 'Photo not available after a reload. Retake the page to see it.',
    previous: 'Previous page',
    next: 'Next page',
    close: 'Close',
    retake: 'Retake this page',
  },
} as const;

// ---------------------------------------------------------------------------
// Chip and notice lookups
// ---------------------------------------------------------------------------

type ChipKey = keyof typeof ENROLLMENT_SCAN_COPY.chip;

/** The chip message for a server page error code. */
export function pageErrorChip(code: PageErrorCode): string {
  return ENROLLMENT_SCAN_COPY.chip[code satisfies ChipKey];
}

/** The chip message for a local (browser-side) page error. */
export function localErrorChip(error: LocalPageError): string {
  return ENROLLMENT_SCAN_COPY.chip[error satisfies ChipKey];
}

/** Retake issues in the order the chip reports them. */
export const RETAKE_ISSUE_ORDER = ['blurry', 'cut_off', 'glare', 'too_dark', 'too_far'] as const satisfies readonly PageIssue[];

/** For a page of quality `retake`: the message for the first issue in RETAKE_ISSUE_ORDER, else 'Hard to read...'. */
export function retakeChip(issues: readonly PageIssue[]): string {
  const first = RETAKE_ISSUE_ORDER.find((issue) => issues.includes(issue));
  return first ? ENROLLMENT_SCAN_COPY.chip[first] : ENROLLMENT_SCAN_COPY.chip.hardToRead;
}

/**
 * One summary line for a notice. `mixed_papers` has no line of its own (the
 * withheld card shows it), so it gives null; so does `typed_name_mismatch`
 * when either name is missing.
 */
export function noticeText(
  notice: ScanNotice,
  names: { paper?: string | null; typed?: string | null } = {}
): string | null {
  const r = ENROLLMENT_SCAN_COPY.result;
  switch (notice.code) {
    case 'truncated': return r.truncated;
    case 'mixed_papers': return null;
    case 'typed_name_mismatch':
      return names.paper && names.typed ? r.typedMismatch(names.paper, names.typed) : null;
    case 'dob_ambiguous': return r.dobAmbiguous;
    case 'dob_conflict': return r.dobConflict;
    case 'sex_conflict': return r.sexConflict;
    case 'admission_conflict': return r.admissionConflict;
    case 'suspicious_lines': return r.suspiciousLines;
    case 'retake_pages_used': return r.retakeUsed(notice.pages ?? []);
    case 'pages_skipped': return r.pagesSkipped(notice.pages ?? []);
    case 'llm_unavailable': return r.llmUnavailable;
  }
}
