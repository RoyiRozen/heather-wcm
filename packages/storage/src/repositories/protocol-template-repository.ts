/**
 * Protocol Template Repository
 * Database operations for protocol templates and touchpoints
 */

import { randomUUID } from 'crypto';
import { eq, and, desc, inArray } from 'drizzle-orm';
import {
  db,
  protocolTemplates,
  protocolTouchpoints,
  type ProtocolTemplate,
  type NewProtocolTemplate,
  type ProtocolTouchpoint,
  type NewProtocolTouchpoint,
} from '../db';
import {
  buildTemplateGraphDocument,
  computeNodeSortOrder,
  normalizeGraphDocument,
  validateGraphDocument,
  type ProtocolGraphDocument,
} from '../lib/protocol-graph';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('protocol-template-repository');

type AccessScope = 'shared' | 'private';

export interface SaveGraphTemplateVersionInput {
  existingTemplateId?: string;
  createdBy?: string | null;
  name: string;
  description?: string | null;
  defaultLanguage?: 'en' | 'es';
  caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply' | null;
  accessScope?: AccessScope;
  /** Org isolation (doc 12): NULL = global template; non-NULL = org-owned. */
  organizationId?: string | null;
  graph: ProtocolGraphDocument;
}

/**
 * Org visibility rule (doc 12 PR-C): a template is visible to a request iff
 * it is global (organizationId NULL), belongs to one of the user's orgs, or
 * was created by the user. Unscoped users (scope null/undefined) see all.
 */
export function templateVisibleInScope(
  template: Pick<ProtocolTemplate, 'organizationId' | 'createdBy'>,
  scope: string[] | null | undefined,
  userId?: string | null
): boolean {
  if (scope === null || scope === undefined) return true;
  if (!template.organizationId) return true;
  if (scope.includes(template.organizationId)) return true;
  return Boolean(userId && template.createdBy === userId);
}

export class ProtocolTemplateRepository {
  // ============================================================================
  // PROTOCOL TEMPLATES
  // ============================================================================

  /**
   * Create a new protocol template
   */
  async create(data: NewProtocolTemplate): Promise<ProtocolTemplate> {
    logger.info('Creating protocol template', { name: data.name, type: data.type });
    const result = await db.insert(protocolTemplates).values(data).returning();
    return result[0];
  }

  /**
   * Find template by ID
   */
  async findById(id: string): Promise<ProtocolTemplate | undefined> {
    const result = await db
      .select()
      .from(protocolTemplates)
      .where(eq(protocolTemplates.id, id))
      .limit(1);
    return result[0];
  }

  /**
   * Find template by preset key.
   * Prefers the active row, then newest version — seeders deactivate prior
   * rows in-place, so an unordered limit(1) can return a dead template with
   * no (or stale) touchpoints.
   */
  async findByPresetKey(presetKey: string): Promise<ProtocolTemplate | undefined> {
    const result = await db
      .select()
      .from(protocolTemplates)
      .where(eq(protocolTemplates.presetKey, presetKey))
      .orderBy(desc(protocolTemplates.isActive), desc(protocolTemplates.version), desc(protocolTemplates.createdAt))
      .limit(1);
    return result[0];
  }

  /**
   * Find all active templates
   */
  async findAllActive(): Promise<ProtocolTemplate[]> {
    return db
      .select()
      .from(protocolTemplates)
      .where(eq(protocolTemplates.isActive, true))
      .orderBy(desc(protocolTemplates.createdAt));
  }

  /**
   * Find all preset templates
   */
  async findPresets(): Promise<ProtocolTemplate[]> {
    const templates = await db
      .select()
      .from(protocolTemplates)
      .where(
        and(
          eq(protocolTemplates.type, 'preset'),
          eq(protocolTemplates.isActive, true),
        ),
      )
      .orderBy(protocolTemplates.name, desc(protocolTemplates.version), desc(protocolTemplates.createdAt));

    return getLatestTemplatesByFamily(templates);
  }

  /**
   * Find latest shared templates created by admins
   */
  async findSharedLatest(): Promise<ProtocolTemplate[]> {
    const templates = await db
      .select()
      .from(protocolTemplates)
      .where(
        and(
          eq(protocolTemplates.type, 'custom'),
          eq(protocolTemplates.accessScope, 'shared'),
          eq(protocolTemplates.isActive, true),
        ),
      )
      .orderBy(desc(protocolTemplates.updatedAt), desc(protocolTemplates.version), desc(protocolTemplates.createdAt));

    return getLatestTemplatesByFamily(templates);
  }

  /**
   * Find custom private templates created by a user
   */
  async findCustomByUser(userId: string): Promise<ProtocolTemplate[]> {
    const templates = await db
      .select()
      .from(protocolTemplates)
      .where(
        and(
          eq(protocolTemplates.type, 'custom'),
          eq(protocolTemplates.createdBy, userId),
          eq(protocolTemplates.accessScope, 'private'),
          eq(protocolTemplates.isActive, true),
        ),
      )
      .orderBy(desc(protocolTemplates.updatedAt), desc(protocolTemplates.version), desc(protocolTemplates.createdAt));

    return getLatestTemplatesByFamily(templates);
  }

  /**
   * Find all versions for a template family
   */
  async findFamilyVersions(templateFamilyId: string): Promise<ProtocolTemplate[]> {
    return db
      .select()
      .from(protocolTemplates)
      .where(eq(protocolTemplates.templateFamilyId, templateFamilyId))
      .orderBy(desc(protocolTemplates.version), desc(protocolTemplates.createdAt));
  }

  /**
   * Find the latest version for a given template
   */
  async findLatestVersion(templateId: string): Promise<ProtocolTemplate | undefined> {
    const template = await this.findById(templateId);
    if (!template) return undefined;

    const familyId = template.templateFamilyId || template.id;
    const versions = await this.findFamilyVersions(familyId);
    return versions[0];
  }

  /**
   * Update a protocol template
   */
  async update(id: string, data: Partial<NewProtocolTemplate>): Promise<ProtocolTemplate> {
    logger.info('Updating protocol template', { id });
    const result = await db
      .update(protocolTemplates)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(protocolTemplates.id, id))
      .returning();
    return result[0];
  }

  /**
   * Soft delete (deactivate) a template
   */
  async deactivate(id: string): Promise<ProtocolTemplate> {
    return this.update(id, { isActive: false });
  }

  // ============================================================================
  // TOUCHPOINTS
  // ============================================================================

  /**
   * Create a touchpoint for a template
   */
  async createTouchpoint(data: NewProtocolTouchpoint): Promise<ProtocolTouchpoint> {
    logger.info('Creating protocol touchpoint', { templateId: data.templateId, dayOffset: data.dayOffset });
    const result = await db.insert(protocolTouchpoints).values(data).returning();
    return result[0];
  }

  /**
   * Create multiple touchpoints at once
   */
  async createTouchpoints(touchpoints: NewProtocolTouchpoint[]): Promise<ProtocolTouchpoint[]> {
    if (touchpoints.length === 0) return [];
    logger.info('Creating protocol touchpoints', { count: touchpoints.length });
    const result = await db.insert(protocolTouchpoints).values(touchpoints).returning();
    return result;
  }

  /**
   * Find touchpoints for a template
   */
  async findTouchpointsByTemplateId(templateId: string): Promise<ProtocolTouchpoint[]> {
    return db
      .select()
      .from(protocolTouchpoints)
      .where(eq(protocolTouchpoints.templateId, templateId))
      .orderBy(protocolTouchpoints.dayOffset, protocolTouchpoints.sortOrder);
  }

  /**
   * Find touchpoints for multiple templates at once
   */
  async findTouchpointsByTemplateIds(templateIds: string[]): Promise<ProtocolTouchpoint[]> {
    if (templateIds.length === 0) return [];

    return db
      .select()
      .from(protocolTouchpoints)
      .where(inArray(protocolTouchpoints.templateId, templateIds))
      .orderBy(protocolTouchpoints.dayOffset, protocolTouchpoints.sortOrder);
  }

  /**
   * Find a specific touchpoint
   */
  async findTouchpointById(id: string): Promise<ProtocolTouchpoint | undefined> {
    const result = await db
      .select()
      .from(protocolTouchpoints)
      .where(eq(protocolTouchpoints.id, id))
      .limit(1);
    return result[0];
  }

  /**
   * Update a touchpoint
   */
  async updateTouchpoint(id: string, data: Partial<NewProtocolTouchpoint>): Promise<ProtocolTouchpoint> {
    logger.info('Updating protocol touchpoint', { id });
    const result = await db
      .update(protocolTouchpoints)
      .set(data)
      .where(eq(protocolTouchpoints.id, id))
      .returning();
    return result[0];
  }

  /**
   * Delete a touchpoint
   */
  async deleteTouchpoint(id: string): Promise<void> {
    await db.delete(protocolTouchpoints).where(eq(protocolTouchpoints.id, id));
  }

  /**
   * Delete all touchpoints for a template
   */
  async deleteTouchpointsByTemplateId(templateId: string): Promise<void> {
    await db.delete(protocolTouchpoints).where(eq(protocolTouchpoints.templateId, templateId));
  }

  // ============================================================================
  // COMBINED OPERATIONS
  // ============================================================================

  /**
   * Get a template with all its touchpoints
   */
  async findWithTouchpoints(id: string): Promise<{
    template: ProtocolTemplate;
    touchpoints: ProtocolTouchpoint[];
  } | null> {
    const template = await this.findById(id);
    if (!template) return null;

    const touchpoints = await this.findTouchpointsByTemplateId(id);
    return { template, touchpoints };
  }

  /**
   * Get a template with touchpoints and a graph document
   */
  async findWithGraph(id: string): Promise<{
    template: ProtocolTemplate;
    touchpoints: ProtocolTouchpoint[];
    graph: ProtocolGraphDocument;
  } | null> {
    const result = await this.findWithTouchpoints(id);
    if (!result) return null;

    return {
      ...result,
      graph: buildTemplateGraphDocument(result.template, result.touchpoints),
    };
  }

  /**
   * Create a template with touchpoints in a single operation
   */
  async createWithTouchpoints(
    templateData: NewProtocolTemplate,
    touchpointsData: Omit<NewProtocolTouchpoint, 'templateId'>[],
  ): Promise<{ template: ProtocolTemplate; touchpoints: ProtocolTouchpoint[] }> {
    const templateId = templateData.id || randomUUID();
    const familyId = templateData.templateFamilyId || randomUUID();

    const template = await this.create({
      ...templateData,
      id: templateId,
      templateFamilyId: familyId,
      version: templateData.version ?? 1,
    });

    const touchpointsWithTemplateId = touchpointsData.map((tp, index) => ({
      ...tp,
      templateId: template.id,
      sortOrder: tp.sortOrder ?? index,
    }));

    const touchpoints = await this.createTouchpoints(touchpointsWithTemplateId);

    return { template, touchpoints };
  }

  /**
   * Save a graph template. Editing an existing template creates a new version.
   */
  async saveGraphTemplateVersion(
    input: SaveGraphTemplateVersionInput,
  ): Promise<{
    template: ProtocolTemplate;
    touchpoints: ProtocolTouchpoint[];
    graph: ProtocolGraphDocument;
  }> {
    const normalizedGraph = normalizeGraphDocument(input.graph);
    validateGraphDocument(normalizedGraph);

    const existing = input.existingTemplateId
      ? await this.findById(input.existingTemplateId)
      : undefined;

    if (input.existingTemplateId && !existing) {
      throw new Error('Protocol template not found');
    }

    const familyId = existing?.templateFamilyId || existing?.id || randomUUID();
    const latestExisting = existing ? await this.findLatestVersion(existing.id) : undefined;
    const nextVersion = Math.max(existing?.version || 0, latestExisting?.version || 0) + 1;
    const templateId = randomUUID();

    const template = await this.create({
      id: templateId,
      templateFamilyId: familyId,
      version: existing ? nextVersion : 1,
      accessScope: input.accessScope || (existing?.accessScope as AccessScope | undefined) || 'private',
      name: input.name,
      description: input.description ?? null,
      type: existing?.type || 'custom',
      presetKey: existing?.presetKey || null,
      defaultLanguage: input.defaultLanguage || existing?.defaultLanguage || 'en',
      caregiverMode: input.caregiverMode ?? existing?.caregiverMode ?? null,
      isActive: true,
      canvasState: {
        ...normalizedGraph.viewport,
        hasExplicitEdges: true,
      },
      escalationRules: existing?.escalationRules || {},
      createdBy: input.createdBy ?? existing?.createdBy ?? null,
      organizationId: input.organizationId ?? existing?.organizationId ?? null,
    });

    const touchpoints = await this.createTouchpointsFromGraph(template.id, normalizedGraph);

    logger.info('Saved protocol graph template version', {
      templateId: template.id,
      templateFamilyId: template.templateFamilyId,
      version: template.version,
      accessScope: template.accessScope,
      touchpointCount: touchpoints.length,
    });

    return {
      template,
      touchpoints,
      graph: buildTemplateGraphDocument(template, touchpoints),
    };
  }

  private async createTouchpointsFromGraph(
    templateId: string,
    graph: ProtocolGraphDocument,
  ): Promise<ProtocolTouchpoint[]> {
    const normalizedGraph = normalizeGraphDocument(graph);
    const persistedNodeIds = new Map<string, string>();

    for (const node of normalizedGraph.nodes) {
      persistedNodeIds.set(node.id, randomUUID());
    }

    const incomingEdgeByTargetId = new Map(
      normalizedGraph.edges.map((edge) => [edge.targetNodeId, edge] as const),
    );

    const touchpointsData: NewProtocolTouchpoint[] = normalizedGraph.nodes.map((node) => {
      const incomingEdge = incomingEdgeByTargetId.get(node.id);

      return {
        id: persistedNodeIds.get(node.id),
        templateId,
        title: node.title,
        dayOffset: node.dayOffset,
        minuteOffset: node.minuteOffset,
        timeOfDay: node.timeOfDay,
        channel: node.channel,
        purpose: node.purpose,
        checklistItems: node.checklistItems,
        messageTemplate: node.messageTemplate ?? null,
        promptOverride: node.promptOverride ?? null,
        callVariant: node.callVariant ?? null,
        dependsOnTouchpointId: incomingEdge ? persistedNodeIds.get(incomingEdge.sourceNodeId) || null : null,
        runIfOutcomes: incomingEdge?.whenOutcomes || [],
        layoutX: Math.round(node.layout.x),
        layoutY: Math.round(node.layout.y),
        sortOrder: computeNodeSortOrder(normalizedGraph.nodes, node.id),
      };
    });

    return this.createTouchpoints(touchpointsData);
  }
}

function getLatestTemplatesByFamily(templates: ProtocolTemplate[]): ProtocolTemplate[] {
  const latestByFamily = new Map<string, ProtocolTemplate>();

  for (const template of templates) {
    const familyId = template.templateFamilyId || template.id;
    const existing = latestByFamily.get(familyId);

    if (
      !existing ||
      template.version > existing.version ||
      new Date(template.updatedAt).getTime() > new Date(existing.updatedAt).getTime()
    ) {
      latestByFamily.set(familyId, template);
    }
  }

  return Array.from(latestByFamily.values()).sort((left, right) => {
    const updatedAtDiff = new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime();
    if (updatedAtDiff !== 0) return updatedAtDiff;
    return left.name.localeCompare(right.name);
  });
}

export const protocolTemplateRepository = new ProtocolTemplateRepository();
