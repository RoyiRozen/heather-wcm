/**
 * Patient coverage from the chart (0113, FEATURE_EHR_FHIR / eligibility).
 *
 * Member id, group number and subscriber DOB are encrypted with the secret box
 * (AES-256-GCM) under PHI_FIELD_ENCRYPTION_KEY — a key separate from the
 * connector-token key. There is NO plaintext fallback: writing a coverage with
 * any of those fields and no key throws. Ordinary reads never decrypt;
 * `readForEligibility` is the only method that returns plaintext, in memory,
 * for the eligibility adapter.
 */
import { and, asc, eq } from 'drizzle-orm';
import { decryptSecret, encryptSecret, parseSecretBoxKey, SecretBoxKeyError } from '../../../common/src/secret-box';
import { db, patientCoverages, type NewPatientCoverage, type PatientCoverage } from '../db';

export const PHI_FIELD_KEY_ENV = 'PHI_FIELD_ENCRYPTION_KEY';

export function loadPhiFieldKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env[PHI_FIELD_KEY_ENV];
  const key = parseSecretBoxKey(raw);
  if (!key) {
    throw new SecretBoxKeyError(
      raw
        ? `${PHI_FIELD_KEY_ENV} must be 32 bytes as 64 hex chars or 44-char base64`
        : `${PHI_FIELD_KEY_ENV} is not set — refusing to store member ids or DOB`
    );
  }
  return key;
}

export interface CoverageSecrets {
  memberId?: string | null;
  groupNumber?: string | null;
  subscriberDob?: string | null;
}

/** Pure: encrypt the three PHI fields (null stays null). Throws without a key when any field is present. */
export function encryptCoverageSecrets(
  secrets: CoverageSecrets,
  env: NodeJS.ProcessEnv = process.env
): Pick<NewPatientCoverage, 'memberIdEnc' | 'groupNumberEnc' | 'subscriberDobEnc'> {
  const present = [secrets.memberId, secrets.groupNumber, secrets.subscriberDob].some((v) => v != null && v !== '');
  if (!present) return { memberIdEnc: null, groupNumberEnc: null, subscriberDobEnc: null };
  const key = loadPhiFieldKey(env);
  const enc = (value: string | null | undefined) => (value ? encryptSecret(value, { key }) : null);
  return {
    memberIdEnc: enc(secrets.memberId),
    groupNumberEnc: enc(secrets.groupNumber),
    subscriberDobEnc: enc(secrets.subscriberDob),
  };
}

export function decryptCoverageSecrets(
  row: Pick<PatientCoverage, 'memberIdEnc' | 'groupNumberEnc' | 'subscriberDobEnc'>,
  env: NodeJS.ProcessEnv = process.env
): Required<CoverageSecrets> {
  const needsKey = row.memberIdEnc || row.groupNumberEnc || row.subscriberDobEnc;
  const key = needsKey ? loadPhiFieldKey(env) : null;
  const dec = (value: string | null) => (value && key ? decryptSecret(value, { key }) : null);
  return {
    memberId: dec(row.memberIdEnc),
    groupNumber: dec(row.groupNumberEnc),
    subscriberDob: dec(row.subscriberDobEnc),
  };
}

export type PatientCoverageInput = Omit<NewPatientCoverage, 'memberIdEnc' | 'groupNumberEnc' | 'subscriberDobEnc'> &
  CoverageSecrets;

/** A coverage row without its encrypted columns — the shape every non-eligibility reader gets. */
export type PatientCoverageSummary = Omit<PatientCoverage, 'memberIdEnc' | 'groupNumberEnc' | 'subscriberDobEnc'> & {
  memberIdPresent: boolean;
};

function summarize(row: PatientCoverage): PatientCoverageSummary {
  const { memberIdEnc, groupNumberEnc: _g, subscriberDobEnc: _d, ...rest } = row;
  return { ...rest, memberIdPresent: Boolean(memberIdEnc) };
}

export class PatientCoverageRepository {
  /** Upsert by (patient, externalCoverageId). Encrypts before anything reaches the DB. */
  async upsert(input: PatientCoverageInput): Promise<PatientCoverageSummary> {
    const { memberId, groupNumber, subscriberDob, ...fields } = input;
    const encrypted = encryptCoverageSecrets({ memberId, groupNumber, subscriberDob });
    const values: NewPatientCoverage = { ...fields, ...encrypted };
    const [row] = await db
      .insert(patientCoverages)
      .values(values)
      .onConflictDoUpdate({
        target: [patientCoverages.patientId, patientCoverages.externalCoverageId],
        set: { ...fields, ...encrypted, updatedAt: new Date() },
      })
      .returning();
    return summarize(row);
  }

  async listForPatient(patientId: string): Promise<PatientCoverageSummary[]> {
    const rows = await db
      .select()
      .from(patientCoverages)
      .where(eq(patientCoverages.patientId, patientId))
      .orderBy(asc(patientCoverages.createdAt));
    return rows.map(summarize);
  }

  async getPrimary(patientId: string): Promise<PatientCoverageSummary | undefined> {
    const [row] = await db
      .select()
      .from(patientCoverages)
      .where(and(eq(patientCoverages.patientId, patientId), eq(patientCoverages.isPrimary, true)))
      .orderBy(asc(patientCoverages.createdAt))
      .limit(1);
    return row ? summarize(row) : undefined;
  }

  /** Eligibility adapter ONLY: decrypted subscriber data, in memory. Never log the result. */
  async readForEligibility(
    patientId: string
  ): Promise<(PatientCoverageSummary & Required<CoverageSecrets>) | null> {
    const [row] = await db
      .select()
      .from(patientCoverages)
      .where(and(eq(patientCoverages.patientId, patientId), eq(patientCoverages.isPrimary, true)))
      .orderBy(asc(patientCoverages.createdAt))
      .limit(1);
    if (!row) return null;
    return { ...summarize(row), ...decryptCoverageSecrets(row) };
  }

  async recordCheck(
    id: string,
    result: { status: PatientCoverage['lastStatus']; benefits?: Record<string, unknown>; at: Date }
  ): Promise<void> {
    await db
      .update(patientCoverages)
      .set({
        lastStatus: result.status,
        lastCheckedAt: result.at,
        ...(result.benefits ? { benefits: result.benefits } : {}),
        updatedAt: result.at,
      })
      .where(eq(patientCoverages.id, id));
  }
}

export const patientCoverageRepository = new PatientCoverageRepository();
