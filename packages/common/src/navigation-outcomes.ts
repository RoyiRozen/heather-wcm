/** Shared verification contract for clinician-recorded navigation outcomes. */
export const NAVIGATION_OUTCOMES = [
  {
    key: 'appointment', title: 'Suitable appointment booked',
    description: 'The clinic accepts the patient, with coverage and referral requirements resolved.',
    fields: [
      { key: 'booking', label: 'Accepted clinic, appointment date/time and location' },
      { key: 'suitability', label: 'Suitability for the required care and patient needs' },
      { key: 'coverage', label: 'Coverage / cost arrangement confirmed' },
      { key: 'referral', label: 'Referral / authorization resolved (or why not required)' },
    ],
  },
  {
    key: 'medications', title: 'Medications & supplies obtained',
    description: 'Confirm the patient has the prescribed items in hand.',
    fields: [
      { key: 'medications', label: 'Medications received, by whom and when' },
      { key: 'supplies', label: 'Supplies received (or why none are required)' },
    ],
  },
  {
    key: 'transportation', title: 'Round-trip transportation arranged',
    description: 'Confirm travel to care and a workable return trip.',
    fields: [
      { key: 'outbound', label: 'Outbound provider, pickup time and booking confirmation' },
      { key: 'return', label: 'Return trip provider, pickup plan and confirmation' },
      { key: 'accessibility', label: 'Mobility / escort needs accommodated (or not required)' },
    ],
  },
  {
    key: 'services', title: 'Home & community services started',
    description: 'Confirm acceptance and actual service delivery, including food access.',
    fields: [
      { key: 'acceptance', label: 'Services needed and accepting agencies / community providers' },
      { key: 'started', label: 'First service delivered: what happened and when' },
      { key: 'food', label: 'Food access addressed (or why no support is needed)' },
    ],
  },
  {
    key: 'clinical_handoff', title: 'Clinical team loop closed',
    description: 'The responsible team knows about attendance and any worsening symptoms.',
    fields: [
      { key: 'team', label: 'Responsible clinical team and contact route' },
      { key: 'process', label: 'Agreed escalation triggers, response time and backup contact' },
      { key: 'attendance', label: 'Attendance / missed-visit status and team acknowledgment' },
      { key: 'symptoms', label: 'Worsening symptoms and acknowledgment (or no worsening reported)' },
    ],
  },
] as const;

export type NavigationOutcomeKind = typeof NAVIGATION_OUTCOMES[number]['key'];
export const NAVIGATION_STATUSES = ['not_started', 'in_progress', 'blocked', 'verified', 'not_needed'] as const;
export type NavigationOutcomeStatus = typeof NAVIGATION_STATUSES[number];

export interface NavigationOutcomeInput {
  expectedRevision: number;
  status: NavigationOutcomeStatus;
  owner: string;
  details: Record<string, string>;
  evidence: string;
  confirmedAt: string | null;
  nextStep: string;
  followUpAt: string | null;
}

export interface NavigationOutcomeRecord extends Omit<NavigationOutcomeInput, 'expectedRevision'> {
  id: string;
  patientId: string;
  kind: NavigationOutcomeKind;
  revision: number;
  recordedAt: string;
  recordedBy: string;
  recordedByName: string;
}

export function isNavigationOutcomeKind(value: string): value is NavigationOutcomeKind {
  return NAVIGATION_OUTCOMES.some((outcome) => outcome.key === value);
}

/** Validate unknown requests before storing them; clients cannot attest for another user. */
export function validateNavigationOutcome(
  kind: NavigationOutcomeKind, value: unknown, now = new Date(),
): { data: NavigationOutcomeInput; error?: never } | { error: string; data?: never } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'An outcome is required.' };
  const body = value as Record<string, unknown>;
  if (!Number.isInteger(body.expectedRevision) || (body.expectedRevision as number) < 0) return { error: 'A valid revision is required.' };
  if (!NAVIGATION_STATUSES.includes(body.status as NavigationOutcomeStatus)) return { error: 'Invalid outcome status.' };
  for (const key of ['owner', 'evidence', 'nextStep']) {
    if (typeof body[key] !== 'string' || (body[key] as string).length > 4000) return { error: `${key} must be text of at most 4,000 characters.` };
  }
  if (!body.details || typeof body.details !== 'object' || Array.isArray(body.details)) return { error: 'Outcome details are required.' };
  const definition = NAVIGATION_OUTCOMES.find((outcome) => outcome.key === kind)!;
  const rawDetails = body.details as Record<string, unknown>;
  const details: Record<string, string> = {};
  if (Object.keys(rawDetails).some((key) => !definition.fields.some((field) => field.key === key))) return { error: 'Unknown outcome detail.' };
  for (const field of definition.fields) {
    const detail = rawDetails[field.key] ?? '';
    if (typeof detail !== 'string' || detail.length > 4000) return { error: `${field.label} must be text of at most 4,000 characters.` };
    details[field.key] = detail.trim();
  }
  for (const key of ['confirmedAt', 'followUpAt']) {
    const date = body[key];
    if (date !== null && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(date) || !Number.isFinite(Date.parse(date)))) return { error: `${key} must be a valid timestamp with a timezone or null.` };
  }
  const data: NavigationOutcomeInput = {
    expectedRevision: body.expectedRevision as number,
    status: body.status as NavigationOutcomeStatus,
    owner: (body.owner as string).trim(), details,
    evidence: (body.evidence as string).trim(),
    confirmedAt: body.confirmedAt as string | null,
    nextStep: (body.nextStep as string).trim(),
    followUpAt: body.followUpAt as string | null,
  };
  if (data.status !== 'not_started' && !data.owner) return { error: 'Assign a responsible owner.' };
  if (data.status === 'in_progress' || data.status === 'blocked') {
    if (!data.nextStep || !data.followUpAt) return { error: 'Record the next action and follow-up time.' };
  }
  if (data.status === 'verified' || data.status === 'not_needed') {
    if (!data.evidence || !data.confirmedAt) return { error: 'Record the confirmation source, evidence and confirmation time.' };
    if (Date.parse(data.confirmedAt) > now.getTime()) return { error: 'Confirmation time cannot be in the future.' };
  }
  if (data.status === 'verified') {
    const missing = definition.fields.find((field) => !details[field.key]);
    if (missing) return { error: `Before verifying, record: ${missing.label}.` };
  }
  // Reopening an outcome must clear its old verification timestamp.
  if (data.status !== 'verified' && data.status !== 'not_needed') data.confirmedAt = null;
  return { data };
}
