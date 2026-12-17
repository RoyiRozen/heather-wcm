/**
 * Consumer Heather metrics loader (Wave 6): loads goals + actions for a period
 * (optionally one org / one patient) through the repositories and hands them
 * to the pure computeConsumerAgentMetrics(). Mirrors laura-units-loader.ts.
 */

import { agentActionRepository, agentGoalRepository } from '../../../../packages/storage/src/repositories/agent-goal-repository';
import type { AgentAction } from '../../../../packages/storage/src/db';
import { computeConsumerAgentMetrics, type ConsumerAgentInput, type ConsumerAgentMetrics } from './consumer-agent';

export interface ConsumerAgentQuery {
  periodStart: Date;
  periodEnd: Date;
  organizationId?: string;
  patientId?: string;
}

export async function loadConsumerAgentInput(query: ConsumerAgentQuery): Promise<ConsumerAgentInput> {
  let goals = await agentGoalRepository.listCreatedBetween(query.periodStart, query.periodEnd, {
    organizationId: query.organizationId,
  });
  if (query.patientId) goals = goals.filter((g) => g.patientId === query.patientId);
  const actions: AgentAction[] = [];
  for (const goal of goals) actions.push(...(await agentActionRepository.listByGoal(goal.id)));
  return { goals, actions, periodStart: query.periodStart, periodEnd: query.periodEnd };
}

export async function loadConsumerAgentMetrics(query: ConsumerAgentQuery): Promise<ConsumerAgentMetrics> {
  return computeConsumerAgentMetrics(await loadConsumerAgentInput(query));
}
