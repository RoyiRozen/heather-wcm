/**
 * Live call supervision: who may see and do what. Server-side only; the
 * dashboard's controls are presentation.
 *
 * Authorization is users.role (never professional_role). Organization access
 * is the user's ACTIVE memberships, read from the database every time, and it
 * applies whatever FEATURE_ORG_ISOLATION says: the "unscoped because the flag
 * is off and you have no membership" fallback of computeOrgScope does NOT
 * grant access here. The patient's own scope check (patientVisibleInScope)
 * still runs in the routes on top of this.
 *
 *   view status / transcript / outcome  admin, or case_manager in the call's org
 *   End Call                            admin, or case_manager in the call's org
 *   answer a question                   case_manager in the org who is the named
 *                                       owner, or covering (workflow policy)
 *   acknowledge / close a handoff       same as answering, for the handoff owner
 *   purge a transcript                  admin
 * Reviewers, developers, clinical reviewers, patients and caregivers: none.
 */
import type { SupervisionPermissions } from '../../../../../packages/common/src/call-supervision/types';
import type { CallSupervisionCallRow } from '../../../../../packages/triage/src/call-supervision/store';
import type { CoveragePolicy } from '../../../../../packages/triage/src/call-supervision/types';
import { supervisedWorkflowByKey } from '../../../../../packages/triage/src/call-supervision/workflow';

export interface SupervisionActor {
  userId: string;
  role: string;
  name: string | null;
  /** Active organization memberships (always read, isolation flag or not). */
  orgIds: readonly string[];
}

export interface ActorDeps {
  listActiveOrgIdsForUser(userId: string): Promise<string[]>;
}

export async function resolveSupervisionActor(
  user: { id: string; role?: string | null; name?: string | null; email?: string | null } | undefined | null,
  deps: ActorDeps
): Promise<SupervisionActor | null> {
  if (!user || typeof user.id !== 'string' || user.id.length === 0) return null;
  // A failed membership read throws (the route answers 500, the socket denies):
  // treating it as "no memberships" would answer a confident, empty list.
  const orgIds = await deps.listActiveOrgIdsForUser(user.id);
  return { userId: user.id, role: (user.role ?? '').trim(), name: user.name?.trim() || user.email || null, orgIds };
}

type CallScope = Pick<CallSupervisionCallRow, 'organizationId'>;

function memberOf(actor: SupervisionActor, call: CallScope): boolean {
  return typeof call.organizationId === 'string' && actor.orgIds.includes(call.organizationId);
}

export function canViewCall(actor: SupervisionActor | null, call: CallScope): boolean {
  if (!actor) return false;
  if (actor.role === 'admin') return true;
  return actor.role === 'case_manager' && memberOf(actor, call);
}

export function canEndCall(actor: SupervisionActor | null, call: CallScope): boolean {
  return canViewCall(actor, call);
}

/** A human care manager allowed to act for the named owner under the workflow's coverage policy. */
export function isCoveringCareManager(
  actor: SupervisionActor | null,
  call: CallScope,
  ownerUserId: string | null,
  policy: CoveragePolicy | string
): boolean {
  if (!actor || actor.role !== 'case_manager' || !memberOf(actor, call)) return false;
  if (ownerUserId && actor.userId === ownerUserId) return true;
  return policy === 'named_owner_or_org_case_managers';
}

export function coveragePolicyForCall(call: Pick<CallSupervisionCallRow, 'workflowKey'>): CoveragePolicy {
  return supervisedWorkflowByKey(call.workflowKey)?.coverage.policy ?? 'named_owner_only';
}

export function canPurgeTranscript(actor: SupervisionActor | null): boolean {
  return actor?.role === 'admin';
}

export function permissionsFor(
  actor: SupervisionActor | null,
  call: CallSupervisionCallRow,
  handoff: { nextOwnerUserId: string | null; state: string } | null
): SupervisionPermissions {
  const view = canViewCall(actor, call);
  const policy = coveragePolicyForCall(call);
  const handoffActor = handoff ? isCoveringCareManager(actor, call, handoff.nextOwnerUserId, policy) : false;
  return {
    viewTranscript: view && call.transcriptState !== 'purged',
    endCall: canEndCall(actor, call),
    answer: isCoveringCareManager(actor, call, call.ownerUserId, policy),
    acknowledge: handoffActor && handoff?.state === 'awaiting_acknowledgement',
    close: handoffActor && handoff?.state === 'acknowledged',
    purge: canPurgeTranscript(actor) && call.transcriptState !== 'purged',
  };
}
