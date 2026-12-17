/**
 * EHR discharge polling (close the loop, C3.5; FEATURE_EHR_FHIR).
 *
 * runEhrPoll({ now }) rides the every-minute pass (the /api/cron/protocol-executor
 * route AND the in-process interval in server.ts — the only two call sites).
 * For each active, poll-enabled connection whose interval has elapsed it:
 *   1. claims the connection (CAS on poll_claimed_at; a lost claim = skip,
 *      so the two runners never poll the same connection)
 *   2. finds finished encounters since last_polled_at minus a 10-minute overlap
 *      (first poll: the last 72 hours) — a server-wide search when the vendor
 *      profile supports it, else per known patient (Epic/Oracle need `patient`)
 *   3. ingests each inpatient / emergency / observation encounter
 *   4. releases the claim, moving the watermark only after a successful pass
 * Never throws; one failing connection never stops the others.
 */
import type { Encounter } from 'fhir/r4';

import { createLogger } from '../../../../../packages/common/src/logger';
import type { FhirClient } from '../../../../../packages/common/src/fhir';
import type { EhrConnection } from '../../../../../packages/storage/src/schema';
import type { IngestResult } from './ingest';

const logger = createLogger('ehr-poll');

const OVERLAP_MS = 10 * 60_000;
const FIRST_POLL_LOOKBACK_MS = 72 * 3_600_000;
const DISCHARGE_CLASSES = new Set(['IMP', 'EMER', 'OBSENC', 'ACUTE', 'NONAC']);
const MAX_ENCOUNTERS_PER_CONNECTION = 50;

export interface EhrPollSummary {
  skipped?: 'flag_off';
  connections: number;
  claimed: number;
  encountersSeen: number;
  results: Record<string, number>;
  errors: number;
}

export interface EhrPollDeps {
  isEnabled: () => boolean;
  listPollable: () => Promise<EhrConnection[]>;
  claimPoll: (id: string, now: Date) => Promise<EhrConnection | null>;
  releasePoll: (id: string, polledAt: Date | null) => Promise<void>;
  getClient: (connectionId: string) => Promise<FhirClient>;
  listKnownPatients: (connectionId: string) => Promise<string[]>;
  ingest: (params: { connectionId: string; patientExternalId: string; encounterExternalId: string }) => Promise<IngestResult>;
}

/** Pure: is this connection due, given its interval? */
export function isConnectionDue(connection: Pick<EhrConnection, 'lastPolledAt' | 'pollIntervalMinutes'>, now: Date): boolean {
  if (!connection.lastPolledAt) return true;
  return now.getTime() - connection.lastPolledAt.getTime() >= connection.pollIntervalMinutes * 60_000;
}

/** Pure: the search watermark for this pass. */
export function pollSince(connection: Pick<EhrConnection, 'lastPolledAt'>, now: Date): Date {
  return connection.lastPolledAt ? new Date(connection.lastPolledAt.getTime() - OVERLAP_MS) : new Date(now.getTime() - FIRST_POLL_LOOKBACK_MS);
}

function isDischarge(encounter: Encounter): boolean {
  return encounter.status === 'finished' && DISCHARGE_CLASSES.has(encounter.class?.code ?? '');
}

async function findEncounters(client: FhirClient, since: Date, knownPatients: () => Promise<string[]>): Promise<Encounter[]> {
  const date = `ge${since.toISOString().slice(0, 19)}`;
  const search = client.profile.encounterSearch;
  if (!search.requiresPatient && search.supportsStatus && search.supportsDate) {
    const result = await client.search<Encounter>('Encounter', {
      status: 'finished',
      date,
      ...(search.supportsClass ? { class: 'IMP,EMER,OBSENC' } : {}),
    });
    return result.resources.filter(isDischarge);
  }
  const found: Encounter[] = [];
  for (const patient of await knownPatients()) {
    const result = await client.search<Encounter>('Encounter', {
      patient: patient.replace(/^Patient\//, ''),
      ...(search.supportsDate ? { date } : {}),
    });
    found.push(...result.resources.filter(isDischarge));
  }
  return found;
}

export async function runEhrPoll(params: { now: Date }, depsOverride: Partial<EhrPollDeps> = {}): Promise<EhrPollSummary> {
  const summary: EhrPollSummary = { connections: 0, claimed: 0, encountersSeen: 0, results: {}, errors: 0 };
  try {
    const deps = { ...(await defaultPollDeps()), ...depsOverride } as EhrPollDeps;
    if (!deps.isEnabled()) return { ...summary, skipped: 'flag_off' };
    const connections = (await deps.listPollable()).filter((c) => isConnectionDue(c, params.now));
    summary.connections = connections.length;
    for (const connection of connections) {
      const claimed = await deps.claimPoll(connection.id, params.now);
      if (!claimed) continue;
      summary.claimed += 1;
      let ok = false;
      try {
        const client = await deps.getClient(connection.id);
        const encounters = (await findEncounters(client, pollSince(connection, params.now), () => deps.listKnownPatients(connection.id))).slice(
          0,
          MAX_ENCOUNTERS_PER_CONNECTION
        );
        summary.encountersSeen += encounters.length;
        for (const encounter of encounters) {
          const subject = encounter.subject?.reference;
          if (!subject || !encounter.id) continue;
          try {
            const result = await deps.ingest({ connectionId: connection.id, patientExternalId: subject, encounterExternalId: `Encounter/${encounter.id}` });
            summary.results[result.status] = (summary.results[result.status] ?? 0) + 1;
          } catch (error) {
            summary.errors += 1;
            logger.warn('EHR ingest failed during poll', { connectionId: connection.id, error: error instanceof Error ? error.message : String(error) });
          }
        }
        ok = true;
      } catch (error) {
        summary.errors += 1;
        logger.warn('EHR poll failed for a connection', { connectionId: connection.id, error: error instanceof Error ? error.message : String(error) });
      } finally {
        await deps.releasePoll(connection.id, ok ? params.now : null).catch(() => undefined);
      }
    }
  } catch (error) {
    summary.errors += 1;
    logger.error('EHR poll pass failed', { error: error instanceof Error ? error.message : String(error) });
  }
  return summary;
}

async function defaultPollDeps(): Promise<EhrPollDeps> {
  const [{ ehrConnectionRepository }, { patientExternalIdRepository }, { getFhirClientForConnection }, { ingestEncounter }, { isFeatureEnabled }] =
    await Promise.all([
      import('../../../../../packages/storage/src/repositories/ehr-connection-repository'),
      import('../../../../../packages/storage/src/repositories/patient-external-id-repository'),
      import('./connection-client'),
      import('./ingest'),
      import('../feature-flags'),
    ]);
  return {
    isEnabled: () => isFeatureEnabled('FEATURE_EHR_FHIR'),
    listPollable: () => ehrConnectionRepository.listPollable(),
    claimPoll: (id, now) => ehrConnectionRepository.claimPoll(id, now),
    releasePoll: (id, polledAt) => ehrConnectionRepository.releasePoll(id, polledAt),
    getClient: async (id) => (await getFhirClientForConnection(id)).client,
    listKnownPatients: async (id) => (await patientExternalIdRepository.listPatientsForConnection(id)).map((row) => row.externalId),
    ingest: (p) => ingestEncounter(p),
  };
}
