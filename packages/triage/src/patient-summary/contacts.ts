/**
 * Patient summary "Who to contact": chosen by code, never by the model.
 *
 * ED lane follows the own-doctor rule: the follow-up office printed on the
 * papers, the ED follow-up office only when both its phone and its hours are
 * set (the where-to-go rule), then Heather and 911. No line promises a call.
 * HF lane: the care team with the patient's coordinator phone when set, then
 * Heather and 911.
 *
 * Pure.
 */
import { PATIENT_SUMMARY_COPY } from './copy';
import type { SummaryContact, SummaryLane } from './types';
import { phoneDigits } from './text';

export interface ContactSources {
  lane: SummaryLane;
  /** Offices printed on the papers (or the chart's structured follow-ups), page order. */
  followUpOffices: ReadonlyArray<{ label: string; phone: string }>;
  /** systemSettings ED follow-up office phone; offered only when hours are set too. */
  edOffice: { phone: string; hoursSet: boolean } | null;
  /** HF: the care team line. Label from the org; phone = patients.coordinatorPhone. */
  careTeam: { label: string | null; phone: string | null } | null;
}

const MAX_OFFICES = 2;

function validPhone(phone: string | null | undefined): phone is string {
  const d = phoneDigits(phone ?? '');
  return d.length >= 10 && d.length <= 11;
}

function cleanLabel(label: string): string {
  return label.replace(/\s+/g, ' ').replace(/[:\n]/g, ' ').trim().slice(0, 60);
}

export function pickContacts(src: ContactSources): SummaryContact[] {
  const c = PATIENT_SUMMARY_COPY.en.contacts;
  const out: SummaryContact[] = [];
  const seen = new Set<string>();
  const add = (contact: SummaryContact) => {
    const key = contact.phone ? phoneDigits(contact.phone).slice(-10) : `${contact.kind}:${contact.label}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(contact);
  };

  if (src.lane === 'ed') {
    for (const office of src.followUpOffices) {
      if (out.filter((o) => o.kind === 'office').length >= MAX_OFFICES) break;
      if (!validPhone(office.phone) || !office.label.trim()) continue;
      add({ kind: 'office', label: cleanLabel(office.label), phone: office.phone.trim() });
    }
    if (src.edOffice && src.edOffice.hoursSet && validPhone(src.edOffice.phone)) {
      add({ kind: 'ed_office', label: c.edOffice, phone: src.edOffice.phone.trim() });
    }
  } else if (src.careTeam) {
    const label = cleanLabel(src.careTeam.label || c.careTeam) || c.careTeam;
    if (validPhone(src.careTeam.phone)) add({ kind: 'care_team', label, phone: src.careTeam.phone!.trim() });
  }

  add({ kind: 'heather', label: c.heather, phone: null });
  add({ kind: 'emergency', label: c.emergency, phone: null });
  return out;
}

/** The office label for a follow-up: "Manish A Parikh's office", or the place as printed. */
export function officeLabel(followUp: { provider?: string | null; place?: string | null; department?: string | null }): string | null {
  const provider = followUp.provider?.trim();
  if (provider) return `${provider}'s office`;
  const place = followUp.place?.trim() || followUp.department?.trim();
  return place || null;
}

/** Every phone the rendered text may carry (contacts), as digits. */
export function allowedPhoneDigits(contacts: readonly SummaryContact[]): string[] {
  return contacts.map((c) => (c.phone ? phoneDigits(c.phone) : '')).filter((d) => d.length >= 7);
}
