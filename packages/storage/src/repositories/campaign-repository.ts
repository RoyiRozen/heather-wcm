/**
 * Campaign Repository
 * Persistence for outreach campaigns and steps
 */

import { asc, eq, inArray } from 'drizzle-orm';
import {
  campaigns,
  campaignSteps,
  type Campaign,
  type CampaignStep,
  type NewCampaign,
  type NewCampaignStep,
  db,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('campaign-repository');

type CreateCampaignInput = Omit<NewCampaign, 'id' | 'createdAt' | 'updatedAt'> & {
  steps?: Array<
    Omit<
      NewCampaignStep,
      'id' | 'campaignId' | 'createdAt' | 'stepOrder'
    > & { stepOrder?: number }
  >;
};

export class CampaignRepository {
  async create(input: CreateCampaignInput): Promise<Campaign & { steps: CampaignStep[] }> {
    logger.info('Creating campaign', { name: input.name, stepCount: input.steps?.length || 0 });

    return db.transaction(async (tx) => {
      const [campaign] = await tx
        .insert(campaigns)
        .values({
          name: input.name,
          description: input.description,
          createdBy: input.createdBy,
          isActive: input.isActive ?? true,
        })
        .returning();

      const stepsToInsert = (input.steps || []).map((step, idx) => ({
        ...step,
        campaignId: campaign.id,
        stepOrder: step.stepOrder ?? idx,
      }));

      const steps =
        stepsToInsert.length > 0
          ? await tx.insert(campaignSteps).values(stepsToInsert).returning()
          : [];

      logger.info('Campaign created', { campaignId: campaign.id, steps: steps.length });
      return { ...campaign, steps };
    });
  }

  async findById(id: string): Promise<(Campaign & { steps: CampaignStep[] }) | undefined> {
    const result = await db.select().from(campaigns).where(eq(campaigns.id, id)).limit(1);
    if (!result[0]) return undefined;

    const steps = await this.findStepsForCampaigns([id]);
    return { ...result[0], steps: steps[id] || [] };
  }

  async findByName(name: string): Promise<(Campaign & { steps: CampaignStep[] }) | undefined> {
    const result = await db.select().from(campaigns).where(eq(campaigns.name, name)).limit(1);
    if (!result[0]) return undefined;

    const steps = await this.findStepsForCampaigns([result[0].id]);
    return { ...result[0], steps: steps[result[0].id] || [] };
  }

  async list(includeInactive = false): Promise<Array<Campaign & { steps: CampaignStep[] }>> {
    const whereClause = includeInactive ? undefined : eq(campaigns.isActive, true);
    const records = await db
      .select()
      .from(campaigns)
      .where(whereClause || undefined)
      .orderBy(asc(campaigns.createdAt));

    const steps = await this.findStepsForCampaigns(records.map((c) => c.id));
    return records.map((campaign) => ({
      ...campaign,
      steps: steps[campaign.id] || [],
    }));
  }

  async update(
    id: string,
    data: Partial<Omit<NewCampaign, 'id'>> & {
      steps?: Array<Omit<NewCampaignStep, 'id' | 'campaignId' | 'createdAt' | 'stepOrder'> & { stepOrder?: number }>;
    }
  ): Promise<Campaign & { steps: CampaignStep[] }> {
    logger.info('Updating campaign', { id, hasSteps: Array.isArray(data.steps) });

    return db.transaction(async (tx) => {
      const [updated] = await tx
        .update(campaigns)
        .set({
          name: data.name,
          description: data.description,
          isActive: data.isActive,
          updatedAt: new Date(),
        })
        .where(eq(campaigns.id, id))
        .returning();

      if (!updated) {
        throw new Error(`Campaign not found: ${id}`);
      }

      let steps: CampaignStep[] = [];
      if (data.steps) {
        await tx.delete(campaignSteps).where(eq(campaignSteps.campaignId, id));
        const stepsToInsert = data.steps.map((step, idx) => ({
          ...step,
          campaignId: id,
          stepOrder: step.stepOrder ?? idx,
        }));
        steps = await tx.insert(campaignSteps).values(stepsToInsert).returning();
      } else {
        steps = await tx
          .select()
          .from(campaignSteps)
          .where(eq(campaignSteps.campaignId, id))
          .orderBy(asc(campaignSteps.stepOrder));
      }

      return { ...updated, steps };
    });
  }

  async setActive(id: string, isActive: boolean): Promise<Campaign> {
    const [updated] = await db
      .update(campaigns)
      .set({ isActive, updatedAt: new Date() })
      .where(eq(campaigns.id, id))
      .returning();

    if (!updated) {
      throw new Error(`Campaign not found: ${id}`);
    }

    return updated;
  }

  private async findStepsForCampaigns(
    campaignIds: string[]
  ): Promise<Record<string, CampaignStep[]>> {
    if (campaignIds.length === 0) return {};

    const rows = await db
      .select()
      .from(campaignSteps)
      .where(inArray(campaignSteps.campaignId, campaignIds))
      .orderBy(asc(campaignSteps.campaignId), asc(campaignSteps.stepOrder));

    return rows.reduce<Record<string, CampaignStep[]>>((acc, step) => {
      acc[step.campaignId] = acc[step.campaignId] || [];
      acc[step.campaignId].push(step);
      return acc;
    }, {});
  }
}

export const campaignRepository = new CampaignRepository();
