/**
 * Protocol Routes
 * API endpoints for protocol templates, patient assignments, and completion tracking
 */

import express from 'express';
import { registerPatientParamScopeGuard } from '../middleware/org-scope';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { isPilotMode, isFeatureEnabled } from '../lib/feature-flags';
import {
  protocolTemplateRepository,
  templateVisibleInScope,
} from '../../../../packages/storage/src/repositories/protocol-template-repository';
import {
  DailyCallLimitError,
  patientProtocolRepository,
} from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { getDailyCallCapacity } from '../../../../packages/triage/src/daily-call-limit';
import { interactionChecklistRepository } from '../../../../packages/storage/src/repositories/interaction-checklist-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { scheduledAppointmentRepository } from '../../../../packages/storage/src/repositories/scheduled-appointment-repository';
import type {
  NewProtocolTemplate,
  NewProtocolTouchpoint,
} from '../../../../packages/storage/src/schema';
import {
  buildTemplateGraphDocument,
  getTouchpointDefinition,
  type ProtocolGraphDocument,
} from '../../../../packages/storage/src/lib/protocol-graph';
import { isTcmProtocol } from '../../../../packages/storage/src/lib/tcm';
import {
  canGenerateTcmOutreachDocumentation,
  generateAndPersistTcmOutreachDocumentation,
} from '../lib/tcm-documentation';
import { assignProtocolToPatient, cancelPatientProtocol } from '../lib/assign-protocol';
import { sendIfOutreachStopped } from '../lib/contact-refusal';
import { findEdTeachBackSession } from '../lib/ed-teachback-session';

const logger = createLogger('protocols-api');
const router = express.Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(router);


function serializeTemplate(
  template: Awaited<ReturnType<typeof protocolTemplateRepository.findById>>,
  touchpoints: Awaited<ReturnType<typeof protocolTemplateRepository.findTouchpointsByTemplateId>>
) {
  if (!template) return null;

  return {
    ...template,
    touchpointCount: touchpoints.length,
    touchpoints,
    graph: buildTemplateGraphDocument(template, touchpoints),
  };
}

// ============================================================================
// PROTOCOL TEMPLATES
// ============================================================================

/**
 * GET /api/protocols/templates
 * List assignable protocol templates:
 * presets + latest shared admin templates + user's private customs
 */
router.get('/templates', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    const isAdmin = req.user?.role === 'admin';

    const presets = await protocolTemplateRepository.findPresets();
    const sharedTemplates = await protocolTemplateRepository.findSharedLatest();
    const privateTemplates = userId
      ? await protocolTemplateRepository.findCustomByUser(userId)
      : [];

    // Org isolation (doc 12): scoped users only see global templates
    // (organizationId NULL — the seeded presets), their orgs' templates, and
    // their own private customs.
    const scope = req.orgScope?.organizationIds;
    const visible = (template: { organizationId?: string | null; createdBy?: string | null }) =>
      templateVisibleInScope(
        template as Parameters<typeof templateVisibleInScope>[0],
        scope,
        userId
      );

    const allTemplates = [...presets, ...sharedTemplates, ...privateTemplates].filter(visible);
    const templateIds = allTemplates.map((t) => t.id);
    const allTouchpoints =
      templateIds.length > 0
        ? await protocolTemplateRepository.findTouchpointsByTemplateIds(templateIds)
        : [];

    const touchpointsByTemplateId: Record<string, any[]> = {};
    allTouchpoints.forEach((tp) => {
      if (!touchpointsByTemplateId[tp.templateId]) {
        touchpointsByTemplateId[tp.templateId] = [];
      }
      touchpointsByTemplateId[tp.templateId].push(tp);
    });

    const allTemplatesWithDetails = allTemplates.map((template) => {
      const touchpoints = touchpointsByTemplateId[template.id] || [];
      return serializeTemplate(template, touchpoints);
    });

    const presetMap = new Map<string, ReturnType<typeof serializeTemplate>>();
    allTemplatesWithDetails
      .filter((template) => template?.type === 'preset')
      .forEach((template) => {
        if (!template) return;
        const key = template.presetKey || template.name;
        const existing = presetMap.get(key);
        if (!existing || template.version > existing.version) {
          presetMap.set(key, template);
        }
      });

    res.json({
      presets: Array.from(presetMap.values()),
      custom: allTemplatesWithDetails.filter((template) => template?.type === 'custom'),
      sharedCount: sharedTemplates.length,
      adminCanEditShared: isAdmin,
    });
  } catch (error) {
    logger.error('Error fetching protocol templates', error);
    res.status(500).json({ error: 'Failed to fetch protocol templates' });
  }
});

/**
 * GET /api/protocols/templates/active
 * Get template IDs of protocols currently assigned to patients
 */
router.get('/templates/active', requireAuth, async (_req: Request, res: Response) => {
  try {
    logger.info('Fetching active protocol template IDs...');
    const activeTemplateIds = await patientProtocolRepository.findAllActiveTemplateIds();
    logger.info('Active template IDs fetched successfully', { count: activeTemplateIds.length });
    res.json({ activeTemplateIds });
  } catch (error) {
    logger.error('Error fetching active template IDs', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    res.status(500).json({ error: 'Failed to fetch active template IDs' });
  }
});

/**
 * GET /api/protocols/templates/:id/graph
 * Get a specific template with its graph document
 */
router.get('/templates/:id/graph', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const result = await protocolTemplateRepository.findWithGraph(id);
    if (
      !result ||
      !templateVisibleInScope(result.template, req.orgScope?.organizationIds, req.user?.id)
    ) {
      res.status(404).json({ error: 'Protocol template not found' });
      return;
    }

    res.json(result);
  } catch (error) {
    logger.error('Error fetching protocol template graph', error);
    res.status(500).json({ error: 'Failed to fetch protocol template graph' });
  }
});

/**
 * POST /api/protocols/templates/graph
 * Create a new shared/private graph template (admin only)
 */
router.post('/templates/graph', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const {
      name,
      description,
      defaultLanguage,
      caregiverMode,
      accessScope = 'shared',
      graph,
    } = req.body as {
      name?: string;
      description?: string | null;
      defaultLanguage?: 'en' | 'es';
      caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply' | null;
      accessScope?: 'shared' | 'private';
      graph?: ProtocolGraphDocument;
    };

    if (!name || !graph) {
      res.status(400).json({ error: 'Missing required fields: name, graph' });
      return;
    }

    const requestedOrgId =
      typeof (req.body as { organizationId?: unknown }).organizationId === 'string'
        ? String((req.body as { organizationId?: unknown }).organizationId)
        : null;
    const creatorScope = req.orgScope?.organizationIds;
    const organizationId =
      requestedOrgId ?? (creatorScope && creatorScope.length === 1 ? creatorScope[0] : null);

    const result = await protocolTemplateRepository.saveGraphTemplateVersion({
      name,
      description,
      defaultLanguage,
      caregiverMode,
      accessScope,
      organizationId,
      graph,
      createdBy: req.user?.id || null,
    });

    res.status(201).json(result);
  } catch (error) {
    logger.error('Error creating graph template', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to create graph template',
    });
  }
});

/**
 * PUT /api/protocols/templates/:id/graph
 * Save a new version of an existing graph template (admin only)
 */
router.put(
  '/templates/:id/graph',
  requireAuth,
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const existing = await protocolTemplateRepository.findById(id);

      if (!existing) {
        res.status(404).json({ error: 'Protocol template not found' });
        return;
      }

      const {
        name,
        description,
        defaultLanguage,
        caregiverMode,
        accessScope = existing.accessScope as 'shared' | 'private',
        graph,
      } = req.body as {
        name?: string;
        description?: string | null;
        defaultLanguage?: 'en' | 'es';
        caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply' | null;
        accessScope?: 'shared' | 'private';
        graph?: ProtocolGraphDocument;
      };

      if (!name || !graph) {
        res.status(400).json({ error: 'Missing required fields: name, graph' });
        return;
      }

      const result = await protocolTemplateRepository.saveGraphTemplateVersion({
        existingTemplateId: id,
        name,
        description,
        defaultLanguage,
        caregiverMode,
        accessScope,
        graph,
        createdBy: req.user?.id || existing.createdBy || null,
      });

      res.json(result);
    } catch (error) {
      logger.error('Error versioning graph template', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to version graph template',
      });
    }
  }
);

/**
 * GET /api/protocols/templates/:id
 * Get a specific template with touchpoints
 */
router.get('/templates/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const result = await protocolTemplateRepository.findWithGraph(id);
    if (
      !result ||
      !templateVisibleInScope(result.template, req.orgScope?.organizationIds, req.user?.id)
    ) {
      res.status(404).json({ error: 'Protocol template not found' });
      return;
    }

    res.json(result);
  } catch (error) {
    logger.error('Error fetching protocol template', error);
    res.status(500).json({ error: 'Failed to fetch protocol template' });
  }
});

/**
 * POST /api/protocols/templates
 * Create a custom protocol template
 */
router.post('/templates', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    const { name, description, defaultLanguage, caregiverMode, touchpoints } = req.body;

    if (!name || !touchpoints || !Array.isArray(touchpoints)) {
      res.status(400).json({ error: 'Missing required fields: name, touchpoints' });
      return;
    }

    // Create template
    const templateData: NewProtocolTemplate = {
      name,
      description,
      type: 'custom',
      accessScope: 'private',
      defaultLanguage: defaultLanguage || 'en',
      caregiverMode: caregiverMode || null,
      isActive: true,
      canvasState: { hasExplicitEdges: false },
      createdBy: userId,
    };

    // Create touchpoints data
    const touchpointsData: Omit<NewProtocolTouchpoint, 'templateId'>[] = touchpoints.map(
      (tp: any, index: number) => ({
        dayOffset: tp.dayOffset ?? 0,
        timeOfDay: tp.timeOfDay || 'morning',
        channel: tp.channel || 'sms',
        purpose: tp.purpose || 'check_in',
        checklistItems: tp.checklistItems || [],
        messageTemplate: tp.messageTemplate,
        promptOverride: tp.promptOverride,
        callVariant: tp.callVariant ?? null,
        sortOrder: index,
      })
    );

    // Org isolation (doc 12): a scoped creator's template belongs to their
    // org (single-org users); platform/multi-org users create global (NULL).
    const creatorScope = req.orgScope?.organizationIds;
    if (creatorScope && creatorScope.length === 1) {
      (templateData as { organizationId?: string | null }).organizationId = creatorScope[0];
    }

    const result = await protocolTemplateRepository.createWithTouchpoints(
      templateData,
      touchpointsData
    );

    logger.info('Created custom protocol template', {
      templateId: result.template.id,
      userId,
      touchpointCount: result.touchpoints.length,
    });

    res.status(201).json(result);
  } catch (error) {
    logger.error('Error creating protocol template', error);
    res.status(500).json({ error: 'Failed to create protocol template' });
  }
});

/**
 * PUT /api/protocols/templates/:id
 * Update a custom protocol template
 */
router.put('/templates/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;
    const { name, description, defaultLanguage, caregiverMode, isActive } = req.body;

    // Check template exists and is custom (presets can't be edited)
    const existing = await protocolTemplateRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Protocol template not found' });
      return;
    }
    if (existing.type === 'preset') {
      res.status(403).json({ error: 'Cannot edit preset templates' });
      return;
    }
    if (existing.createdBy !== userId) {
      res.status(403).json({ error: 'Cannot edit templates created by others' });
      return;
    }

    const updated = await protocolTemplateRepository.update(id, {
      name,
      description,
      defaultLanguage,
      caregiverMode,
      isActive,
    });

    res.json(updated);
  } catch (error) {
    logger.error('Error updating protocol template', error);
    res.status(500).json({ error: 'Failed to update protocol template' });
  }
});

/**
 * DELETE /api/protocols/templates/:id
 * Deactivate a custom protocol template
 */
router.delete('/templates/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;

    const existing = await protocolTemplateRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Protocol template not found' });
      return;
    }
    if (existing.type === 'preset') {
      res.status(403).json({ error: 'Cannot delete preset templates' });
      return;
    }
    if (existing.createdBy !== userId) {
      res.status(403).json({ error: 'Cannot delete templates created by others' });
      return;
    }

    // Soft delete (deactivate)
    await protocolTemplateRepository.deactivate(id);

    res.json({ success: true, message: 'Protocol template deactivated' });
  } catch (error) {
    logger.error('Error deleting protocol template', error);
    res.status(500).json({ error: 'Failed to delete protocol template' });
  }
});

// ============================================================================
// PATIENT PROTOCOL ASSIGNMENTS
// ============================================================================

/**
 * POST /api/protocols/patients/:patientId/assign
 * Assign a protocol to a patient
 *
 * For CTP Home Visit protocols: anchorDate is REQUIRED and must be confirmed
 * For CTP Labs protocols: anchorDate is optional (defaults to current time)
 *
 * The logic lives in lib/assign-protocol.ts (shared with the dev "start over"
 * route and the session cohort script). An ED preset is refused with 409
 * ED_PROTOCOL_ALREADY_ACTIVE while another ED protocol is active, unless the
 * body carries `replaceExisting: true`.
 */
export async function assignProtocolHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body ?? {};
    const result = await assignProtocolToPatient(
      {
        patientId: req.params.patientId,
        templateId: body.templateId,
        startDate: body.startDate,
        language: body.language,
        caregiverPhone: body.caregiverPhone,
        caregiverName: body.caregiverName,
        caregiverMode: body.caregiverMode,
        executeImmediately: body.executeImmediately,
        anchorType: body.anchorType,
        anchorDate: body.anchorDate,
        anchorConfirmed: body.anchorConfirmed,
        replaceExisting: body.replaceExisting === true,
      },
      {
        userId: req.user?.id,
        role: req.user?.role,
        department: req.user?.department ?? null,
        orgScopeIds: req.orgScope?.organizationIds,
      }
    );
    res.status(result.status).json(result.body);
  } catch (error) {
    logger.error('Error assigning protocol to patient', error);
    res.status(500).json({ error: 'Failed to assign protocol' });
  }
}

router.post('/patients/:patientId/assign', requireAuth, assignProtocolHandler);

/**
 * GET /api/protocols/patients/:patientId/appointments
 * Get upcoming appointments for a patient (for protocol assignment UI)
 */
router.get(
  '/patients/:patientId/appointments',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { patientId } = req.params;

      // Get scheduled appointments for the patient
      const appointments = await scheduledAppointmentRepository.findByPatientId(patientId);

      // Filter for upcoming appointments only
      const now = new Date();
      const upcomingAppointments = appointments.filter((apt) => {
        const aptDate = apt.suggestedDate || apt.confirmedDate;
        return aptDate && new Date(aptDate) > now;
      });

      // Sort by date, soonest first
      upcomingAppointments.sort((a, b) => {
        const dateA = a.suggestedDate || a.confirmedDate || new Date();
        const dateB = b.suggestedDate || b.confirmedDate || new Date();
        return new Date(dateA).getTime() - new Date(dateB).getTime();
      });

      res.json({
        appointments: upcomingAppointments.map((apt) => ({
          id: apt.id,
          appointmentType: apt.appointmentType,
          suggestedDate: apt.suggestedDate,
          confirmedDate: apt.confirmedDate,
          provider: apt.provider,
          location: apt.location,
          status: apt.status,
        })),
      });
    } catch (error) {
      logger.error('Error fetching patient appointments', error);
      res.status(500).json({ error: 'Failed to fetch appointments' });
    }
  }
);

/**
 * GET /api/protocols/patients/:patientId
 * Get all protocols for a patient
 */
router.get('/patients/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const { status } = req.query;

    let protocols;
    if (status === 'active') {
      protocols = await patientProtocolRepository.findActiveByPatientId(patientId);
    } else {
      protocols = await patientProtocolRepository.findByPatientId(patientId);
    }

    // Enrich with template info and stats
    const enrichedProtocols = await Promise.all(
      protocols.map(async (protocol) => {
        const template = await protocolTemplateRepository.findById(protocol.templateId);
        const stats = await patientProtocolRepository.getProtocolStats(protocol.id);
        const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(protocol.id);

        return {
          ...protocol,
          template,
          stats,
          touchpoints,
        };
      })
    );

    res.json(enrichedProtocols);
  } catch (error) {
    logger.error('Error fetching patient protocols', error);
    res.status(500).json({ error: 'Failed to fetch patient protocols' });
  }
});

/**
 * POST /api/protocols/patients/:patientId/scheduled-calls
 * Schedule an ad-hoc call for a patient. Creates a lightweight ad-hoc active
 * protocol if the patient has none, so the calendar's "add a call" never fails
 * with "no active protocol".
 */
router.post('/patients/:patientId/scheduled-calls', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const { scheduledAt, purpose, channel, messageTemplate, promptOverride } = req.body;

    if (!scheduledAt || !purpose) {
      res.status(400).json({
        error: 'Missing required fields',
        message: 'scheduledAt and purpose are required',
      });
      return;
    }

    // Pilot P0-9: in study posture, never auto-create an ad-hoc protocol —
    // study patients must stay on their single approved, version-tagged
    // protocol. Scheduling requires an existing active protocol.
    if (isPilotMode()) {
      const active = await patientProtocolRepository.findActiveByPatientId(patientId);
      if (active.length === 0) {
        res.status(409).json({
          error: 'No active protocol',
          message:
            'Pilot mode: ad-hoc protocol auto-creation is disabled. Assign the approved study protocol before scheduling calls.',
        });
        return;
      }
    }

    // Calls are capped per patient per calendar day, across every protocol.
    // Texts are not — a heads-up before a call is not another call.
    if (channel !== 'sms') {
      const capacity = await getDailyCallCapacity(patientId, new Date(scheduledAt));
      if (capacity.atLimit) {
        res.status(409).json({
          error: 'Daily call limit reached',
          message: `This patient already has ${capacity.used} calls scheduled that day (limit ${capacity.limit}). Pick another day, or remove one first.`,
          used: capacity.used,
          limit: capacity.limit,
        });
        return;
      }
    }

    const protocol = await patientProtocolRepository.ensureAdHocProtocol(patientId);
    const touchpoint = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
      channel: channel === 'sms' ? 'sms' : 'call',
      scheduledAt: new Date(scheduledAt),
      purpose,
      messageTemplate,
      promptOverride,
    });

    logger.info('Scheduled ad-hoc call for patient', {
      patientId,
      patientProtocolId: protocol.id,
      touchpointId: touchpoint.id,
    });

    res.status(201).json({ success: true, touchpoint, patientProtocolId: protocol.id });
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error scheduling ad-hoc call', error);
    res.status(500).json({ error: 'Failed to schedule call' });
  }
});

/**
 * DELETE /api/protocols/patients/:patientId/scheduled-calls
 * Remove every pending upcoming call (scheduledAt >= now). SMS is left in place.
 */
router.delete('/patients/:patientId/scheduled-calls', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const result = await patientProtocolRepository.deleteUpcomingPendingCalls(patientId);
    logger.info('Deleted upcoming scheduled calls', { patientId, deleted: result.deleted });
    res.json({ success: true, deleted: result.deleted });
  } catch (error) {
    logger.error('Error deleting upcoming scheduled calls', error);
    res.status(500).json({ error: 'Failed to delete upcoming calls' });
  }
});

/**
 * GET /api/protocols/instances/:id/graph
 * Load a patient protocol graph instance
 */
router.get('/instances/:id/graph', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const graph = await patientProtocolRepository.getPatientProtocolGraph(id);

    if (!graph) {
      res.status(404).json({ error: 'Protocol not found' });
      return;
    }

    res.json(graph);
  } catch (error) {
    logger.error('Error fetching patient protocol graph', error);
    res.status(500).json({ error: 'Failed to fetch patient protocol graph' });
  }
});

/**
 * PUT /api/protocols/instances/:id/graph
 * Save the editable future portion of a patient protocol graph
 */
router.put('/instances/:id/graph', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { graph } = req.body as { graph?: ProtocolGraphDocument };

    if (!graph) {
      res.status(400).json({ error: 'Missing required field: graph' });
      return;
    }

    const result = await patientProtocolRepository.savePatientProtocolGraph(id, graph);
    res.json(result);
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error saving patient protocol graph', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to save patient protocol graph',
    });
  }
});

// ============================================================================
// ACTIVE PROTOCOLS MONITOR (must be before /:id to avoid route conflict)
// ============================================================================

/**
 * GET /api/protocols/active-all
 * Get all active protocols across all patients with enriched data
 * Used by the Active Protocols Monitor page
 */
router.get('/active-all', requireAuth, async (_req: Request, res: Response) => {
  try {
    const protocols = await patientProtocolRepository.findAllActiveWithDetails();

    res.json({
      protocols: protocols.map((p) => ({
        id: p.protocol.id,
        patientId: p.protocol.patientId,
        templateId: p.protocol.templateId,
        status: p.protocol.status,
        startDate: p.protocol.startDate,
        language: p.protocol.language,
        createdAt: p.protocol.createdAt,
        patient: {
          id: p.patient.id,
          firstName: p.patient.firstName,
          lastName: p.patient.lastName,
          phone: p.patient.phone,
        },
        template: {
          id: p.template.id,
          name: p.template.name,
          description: p.template.description,
        },
        stats: p.stats,
        nextTouchpoint: p.nextTouchpoint,
        completedTodayTouchpoints: p.completedTodayTouchpoints,
        pendingTodayTouchpoints: p.pendingTodayTouchpoints,
      })),
      total: protocols.length,
    });
  } catch (error) {
    logger.error('Error fetching active protocols', error);
    res.status(500).json({ error: 'Failed to fetch active protocols' });
  }
});

/**
 * GET /api/protocols/:id
 * Get a specific patient protocol with full details
 */
router.get('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const result = await patientProtocolRepository.findWithTemplate(id);
    if (!result) {
      res.status(404).json({ error: 'Protocol not found' });
      return;
    }

    const stats = await patientProtocolRepository.getProtocolStats(id);
    const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(id);
    const checklists = await interactionChecklistRepository.findByPatientProtocolId(id);

    res.json({
      ...result,
      stats,
      touchpoints,
      checklists,
    });
  } catch (error) {
    logger.error('Error fetching protocol', error);
    res.status(500).json({ error: 'Failed to fetch protocol' });
  }
});

/**
 * GET /api/protocols/:id/timeline
 * Get protocol timeline with enriched touchpoint data and scores
 */
router.get('/:id/timeline', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const protocol = await patientProtocolRepository.findById(id);
    if (!protocol) {
      res.status(404).json({ error: 'Protocol not found' });
      return;
    }

    // Get enriched touchpoints with scores
    let touchpoints: any[] = [];
    try {
      touchpoints = await patientProtocolRepository.findScheduledTouchpointsWithScores(id);
    } catch (error) {
      touchpoints = [];
    }

    // Get trends
    let trends;
    try {
      trends = await patientProtocolRepository.getProtocolTrends(id);
    } catch (error) {
      trends = {
        adherenceTrend: [],
        riskTrend: 'stable' as const,
        engagementRate: 0,
        recentScores: [],
      };
    }

    // Get overall stats
    let stats;
    try {
      stats = await patientProtocolRepository.getProtocolStats(id);
    } catch (error) {
      stats = { total: 0, completed: 0, pending: 0, skipped: 0, completionRate: 0 };
    }

    let scoringStats;
    try {
      scoringStats = await interactionChecklistRepository.getProtocolScoringStats(id);
    } catch (error) {
      scoringStats = {
        totalInteractions: 0,
        averageOverallScore: 0,
        averageCoverageScore: 0,
        averageSafetyScore: 0,
        averageEngagementScore: 0,
        severityCounts: { green: 0, yellow: 0, red: 0 },
        outcomeCounts: {},
      };
    }

    res.json({
      protocolId: id,
      timeline: touchpoints.map((tp) => ({
        id: tp.id,
        scheduledAt: tp.scheduledAt,
        executedAt: tp.executedAt,
        status: tp.status,
        channel: tp.touchpointDetails?.channel || 'sms',
        purpose: tp.touchpointDetails?.purpose || 'check_in',
        dayOffset: tp.touchpointDetails?.dayOffset || 0,
        checklist: tp.checklist,
      })),
      trends,
      stats: {
        ...stats,
        scoring: scoringStats,
      },
    });
  } catch (error) {
    logger.error('Error fetching timeline', error);
    res.status(500).json({ error: 'Failed to fetch timeline' });
  }
});

/**
 * GET /api/protocols/:id/completion
 * Get protocol completion metrics
 */
router.get('/:id/completion', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const protocol = await patientProtocolRepository.findById(id);
    if (!protocol) {
      res.status(404).json({ error: 'Protocol not found' });
      return;
    }

    // Get touchpoint stats (horizontal progress)
    let horizontal;
    try {
      horizontal = await patientProtocolRepository.getProtocolStats(id);
    } catch (error) {
      horizontal = { total: 0, completed: 0, pending: 0, skipped: 0, completionRate: 0 };
    }

    // Get interaction stats (vertical progress)
    let scoringStats;
    try {
      scoringStats = await interactionChecklistRepository.getProtocolScoringStats(id);
    } catch (error) {
      scoringStats = {
        totalInteractions: 0,
        averageOverallScore: 0,
        averageCoverageScore: 0,
        averageSafetyScore: 0,
        averageEngagementScore: 0,
        severityCounts: { green: 0, yellow: 0, red: 0 },
        outcomeCounts: {},
      };
    }

    // Calculate vertical metrics
    const totalInteractions = scoringStats.totalInteractions;

    // Calculate completion rate based on completed vs total touchpoints
    // For interactions, we'll consider them "completed" if they have a checklist
    const averageCompletionRate =
      horizontal.total > 0 ? (horizontal.completed / horizontal.total) * 100 : 0;

    // Count fully completed interactions (those with checklists)
    const fullyCompletedCount = scoringStats.totalInteractions;

    // Item breakdown - for now, we'll use a simple breakdown by outcome
    const itemBreakdown: Record<string, { completed: number; total: number }> = {};
    Object.entries(scoringStats.outcomeCounts).forEach(([outcome, count]) => {
      itemBreakdown[outcome] = { completed: count, total: count };
    });

    // Add a "pending" category for touchpoints that haven't been executed yet
    const pendingTouchpoints = horizontal.pending;
    if (pendingTouchpoints > 0) {
      itemBreakdown['pending'] = { completed: 0, total: pendingTouchpoints };
    }

    // Calculate overall completion (weighted average of touchpoint and interaction completion)
    const touchpointWeight = 0.7;
    const interactionWeight = 0.3;
    const touchpointCompletion = horizontal.completionRate;
    const interactionCompletion =
      totalInteractions > 0 ? (fullyCompletedCount / horizontal.completed) * 100 : 0;
    const overallCompletion =
      touchpointCompletion * touchpointWeight + interactionCompletion * interactionWeight;

    res.json({
      protocolId: id,
      horizontal,
      vertical: {
        totalInteractions,
        averageCompletionRate,
        fullyCompletedCount,
        itemBreakdown,
      },
      overallCompletion: Math.round(overallCompletion * 100) / 100, // Round to 2 decimal places
    });
  } catch (error) {
    logger.error('Error fetching protocol completion', error);
    res.status(500).json({ error: 'Failed to fetch protocol completion' });
  }
});

/**
 * GET /api/protocols/patients/:patientId/summary
 * Get patient protocol summary with trends
 */
router.get('/patients/:patientId/summary', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;

    const summary = await patientProtocolRepository.getPatientProtocolSummary(patientId);

    res.json(summary);
  } catch (error) {
    logger.error('Error fetching patient summary', error);
    res.status(500).json({ error: 'Failed to fetch patient summary' });
  }
});

// ============================================================================
// TOUCHPOINT MANAGEMENT
// ============================================================================

/**
 * POST /api/protocols/touchpoints/:touchpointId/execute
 * Manually execute a scheduled touchpoint
 */
router.post(
  '/touchpoints/:touchpointId/execute',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { touchpointId } = req.params;

      const { executeSingleTouchpoint } = await import(
        '../../../../packages/scheduler/src/protocol-executor'
      );
      const result = await executeSingleTouchpoint(touchpointId);

      if (result.success) {
        logger.info('Touchpoint manually executed', { touchpointId });
        res.json(result);
      } else {
        res.status(400).json(result);
      }
    } catch (error) {
      logger.error('Error executing touchpoint', error);
      res.status(500).json({ error: 'Failed to execute touchpoint' });
    }
  }
);

/**
 * POST /api/protocols/patients/:patientId/start-teach-back
 *
 * ED pilot: launch the Day-0 in-ED teach-back session NOW, from the enrollment
 * success screen, while the patient is still in the department.
 *
 * Runs the protocol's own Day-0 touchpoint rather than an ad-hoc call, so the
 * session carries its variant, checklist, and completion outcome and shows up on
 * the patient's timeline as the protocol step it is. The touchpoint is scheduled
 * for later this morning, and executeSingleTouchpoint refuses anything in the
 * future, so we pull it to now first — the RA pressing the button IS the
 * schedule.
 *
 * Once the session has run there is nothing pending to launch. The route then
 * answers 409 TEACHBACK_ALREADY_RAN, and the caller may repeat the request with
 * `{ rerun: true }` to copy the last session into a fresh pending row (same
 * checklist, prompt and variant; daily call cap enforced) and run that.
 */
export async function startTeachBackHandler(req: Request, res: Response): Promise<void> {
  try {
    const { patientId } = req.params;
    const rerun = req.body?.rerun === true;

    // The Day-0 teach-back session (by purpose, across every protocol that was
    // not cancelled): a runnable `target`, else the latest `lastRun`. Shared
    // with the dev tester bar's restart-teach-back (lib/ed-teachback-session.ts).
    const lookup = await findEdTeachBackSession(patientId);
    const { protocols, lastRun } = lookup;
    let target = lookup.target;

    let isRerun = false;
    if (!target) {
      if (!lastRun) {
        if (!protocols.some((protocol) => protocol.status === 'active')) {
          res.status(400).json({ error: 'Patient has no active protocol' });
          return;
        }
        res.status(404).json({
          error: 'No teach-back session found for this patient',
          hint: 'This patient may be on the follow-up-only arm, which has no in-ED session.',
        });
        return;
      }
      if (!rerun) {
        res.status(409).json({
          error: 'The teach-back session already ran for this patient.',
          code: 'TEACHBACK_ALREADY_RAN',
          hint: 'Send { rerun: true } to run it again.',
        });
        return;
      }
      try {
        const clone = await patientProtocolRepository.cloneScheduledTouchpointForRerun(
          lastRun.id,
          new Date()
        );
        target = { id: clone.id, scheduledAt: clone.scheduledAt };
        isRerun = true;
      } catch (error) {
        if (error instanceof DailyCallLimitError) {
          res.status(429).json({
            error: `This patient already has ${error.used} calls today, the daily limit. Try again tomorrow.`,
            code: error.code,
          });
          return;
        }
        throw error;
      }
    }

    // Nov 6, 2026: the in-ED call waits for this button (held at enrollment).
    const { RA_START_HOLD_REASON } = await import('../../../../packages/scheduler/src/enrollment-contact-timing');
    const releasedHold = await patientProtocolRepository.releaseRaStartHold(target.id, RA_START_HOLD_REASON);

    // Pull a future-dated touchpoint to now so the executor will run it.
    if (new Date(target.scheduledAt).getTime() > Date.now()) {
      await patientProtocolRepository.rescheduleTouchpoint(target.id, new Date());
    }

    const { executeSingleTouchpoint } = await import(
      '../../../../packages/scheduler/src/protocol-executor'
    );
    const result = await executeSingleTouchpoint(target.id);

    if (result.success) {
      logger.info('ED teach-back session launched from enrollment', {
        patientId,
        touchpointId: target.id,
        rerunOf: isRerun ? lastRun?.id : undefined,
        userId: req.user?.id,
      });
      res.json({ ...result, touchpointId: target.id, rerun: isRerun });
    } else {
      // A rerun copy that never ran must not linger as a stray pending call.
      if (isRerun) {
        await patientProtocolRepository.cancelTouchpointIfPending(target.id);
      }
      // Not placed (outreach on hold, daily limit…): it goes back to waiting for
      // the RA rather than ringing on its own later.
      if (releasedHold) {
        await patientProtocolRepository.holdTouchpointForRaStart(target.id, RA_START_HOLD_REASON);
      }
      res.status(400).json(result);
    }
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error starting ED teach-back session', error);
    res.status(500).json({ error: 'Failed to start the teach-back session' });
  }
}

router.post('/patients/:patientId/start-teach-back', requireAuth, startTeachBackHandler);

/**
 * POST /api/protocols/patients/:patientId/start-intro
 *
 * ED transitions lane (dark behind FEATURE_ED_TRANSITIONS): launch the short
 * in-ED intro call NOW, from the enrollment success screen, while the RA is
 * standing with the patient.
 *
 * Cloned from start-teach-back: it runs the protocol's own Day-0 touchpoint
 * (resolved by PURPOSE, not by position) rather than an ad-hoc call, so the
 * session carries its variant, checklist and outcome and shows on the timeline
 * as the protocol step it is. It additionally requires the flag AND the
 * `ed_transitions_7day` preset — a study-arm patient 404s, so the frozen WCM
 * presets can never be launched through this route.
 */
router.post('/patients/:patientId/start-intro', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;

    if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const activeProtocols = await patientProtocolRepository.findActiveByPatientId(patientId);
    if (activeProtocols.length === 0) {
      res.status(400).json({ error: 'Patient has no active protocol' });
      return;
    }

    const RUNNABLE = new Set(['pending', 'overdue', 'skipped']);
    let target: { id: string; scheduledAt: Date | string } | null = null;
    // The same-day call's snapshot records whether the call-window clamp pushed
    // it to the next morning; the intro prompt says "tonight" or "tomorrow
    // morning" from exactly this fact rather than guessing from the clock.
    let sameDayDeferred: { from?: string; to?: string; reason?: string } | null = null;

    for (const protocol of activeProtocols) {
      // Preset guard: this route exists only for the ED transitions lane.
      const template = await protocolTemplateRepository.findById(protocol.templateId);
      if ((template?.presetKey || '') !== 'ed_transitions_7day') continue;

      const scheduled = await patientProtocolRepository.findScheduledTouchpoints(protocol.id);
      for (const row of scheduled) {
        const snapshot = row.definitionSnapshot as
          | { purpose?: string; sameDayDeferred?: { from?: string; to?: string; reason?: string } | null }
          | null;

        let purpose = snapshot?.purpose;
        if (!purpose) {
          const details = await patientProtocolRepository.findScheduledTouchpointWithDetails(row.id);
          purpose = details?.touchpoint?.purpose ?? undefined;
        }

        if (purpose === 'ed_same_day_call' && snapshot?.sameDayDeferred) {
          sameDayDeferred = snapshot.sameDayDeferred;
        }

        if (!RUNNABLE.has(row.status as string)) continue;
        if (purpose === 'ed_intro_session' && !target) {
          target = { id: row.id, scheduledAt: row.scheduledAt };
        }
      }
      if (target) break;
    }

    if (!target) {
      res.status(404).json({
        error: 'No pending intro touchpoint found for this patient',
        hint: 'This patient may not be on the ED transitions lane, or the intro call already ran.',
      });
      return;
    }

    // Pull a future-dated touchpoint to now so the executor will run it.
    if (new Date(target.scheduledAt).getTime() > Date.now()) {
      await patientProtocolRepository.rescheduleTouchpoint(target.id, new Date());
    }

    const { executeSingleTouchpoint } = await import(
      '../../../../packages/scheduler/src/protocol-executor'
    );
    const result = await executeSingleTouchpoint(target.id);

    if (result.success) {
      logger.info('ED intro call launched from enrollment', {
        patientId,
        touchpointId: target.id,
        sameDayDeferred: sameDayDeferred?.reason ?? null,
        userId: req.user?.id,
      });
      res.json({ ...result, touchpointId: target.id, sameDayDeferred });
    } else {
      res.status(400).json(result);
    }
  } catch (error) {
    logger.error('Error starting ED intro call', error);
    res.status(500).json({ error: 'Failed to start the intro call' });
  }
});

/**
 * PATCH /api/protocols/touchpoints/:touchpointId/reschedule
 * Reschedule a touchpoint to a new date/time
 */
router.patch(
  '/touchpoints/:touchpointId/reschedule',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { touchpointId } = req.params;
      const { scheduledAt } = req.body;

      if (!scheduledAt) {
        res.status(400).json({ error: 'Missing required field: scheduledAt' });
        return;
      }

      const updated = await patientProtocolRepository.rescheduleTouchpoint(
        touchpointId,
        new Date(scheduledAt)
      );
      logger.info('Touchpoint rescheduled', { touchpointId, newScheduledAt: scheduledAt });

      res.json({ success: true, touchpoint: updated });
    } catch (error) {
      logger.error('Error rescheduling touchpoint', error);
      res.status(500).json({ error: 'Failed to reschedule touchpoint' });
    }
  }
);

/**
 * PATCH /api/protocols/touchpoints/:touchpointId
 * Update a scheduled touchpoint with overrides (channel, message, etc)
 */
router.patch('/touchpoints/:touchpointId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { touchpointId } = req.params;
    const { scheduledAt, channel, messageTemplate, promptOverride } = req.body;

    // Get existing touchpoint to preserve other result data
    const existing =
      await patientProtocolRepository.findScheduledTouchpointWithDetails(touchpointId);
    if (!existing) {
      res.status(404).json({ error: 'Touchpoint not found' });
      return;
    }

    const definition = getTouchpointDefinition(
      existing.scheduledTouchpoint,
      existing.touchpoint || undefined
    );
    const updatedDefinition = {
      ...definition,
      channel: channel || definition.channel,
      messageTemplate: messageTemplate ?? definition.messageTemplate ?? null,
      promptOverride: promptOverride ?? definition.promptOverride ?? null,
      sourceType: 'instance' as const,
    };

    const updateData: any = {
      definitionSnapshot: updatedDefinition,
      updatedAt: new Date(),
    };

    if (scheduledAt) {
      updateData.scheduledAt = new Date(scheduledAt);
    }

    // We need a generic update method in the repository or use db directly
    // For now, let's use the db directly since we're in the route handling
    const { db, scheduledProtocolTouchpoints } = await import(
      '../../../../packages/storage/src/db'
    );
    const { eq } = await import('drizzle-orm');

    const [updated] = await db
      .update(scheduledProtocolTouchpoints)
      .set(updateData)
      .where(eq(scheduledProtocolTouchpoints.id, touchpointId))
      .returning();

    logger.info('Touchpoint updated with definition snapshot', { touchpointId });

    res.json({ success: true, touchpoint: updated });
  } catch (error) {
    logger.error('Error updating touchpoint', error);
    res.status(500).json({ error: 'Failed to update touchpoint' });
  }
});

/**
 * PATCH /api/protocols/touchpoints/:touchpointId/skip
 * Skip a scheduled touchpoint
 */
router.patch(
  '/touchpoints/:touchpointId/skip',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { touchpointId } = req.params;
      const { reason } = req.body;

      const updated = await patientProtocolRepository.skipTouchpoint(touchpointId, reason);
      logger.info('Touchpoint skipped', { touchpointId, reason });

      res.json({ success: true, touchpoint: updated });
    } catch (error) {
      logger.error('Error skipping touchpoint', error);
      res.status(500).json({ error: 'Failed to skip touchpoint' });
    }
  }
);

/**
 * GET /api/protocols/touchpoints/:touchpointId
 * Get details for a single touchpoint including transcript
 */
router.get('/touchpoints/:touchpointId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { touchpointId } = req.params;

    const touchpointData =
      await patientProtocolRepository.findScheduledTouchpointWithDetails(touchpointId);
    if (!touchpointData) {
      res.status(404).json({ error: 'Touchpoint not found' });
      return;
    }

    // Get associated checklist if exists
    const checklists = await interactionChecklistRepository.findByPatientProtocolId(
      touchpointData.patientProtocol.id
    );
    const checklist = checklists.find((c) => c.scheduledTouchpointId === touchpointId);

    // Get transcript if checklist has one
    let transcript = null;
    if (checklist?.transcriptId) {
      const transcriptRepository = (
        await import('../../../../packages/storage/src/repositories/transcript-repository')
      ).transcriptRepository;
      transcript = await transcriptRepository.findById(checklist.transcriptId);
    }

    const mergedTouchpoint = getTouchpointDefinition(
      touchpointData.scheduledTouchpoint,
      touchpointData.touchpoint || undefined
    );
    const protocolData = await patientProtocolRepository.findWithTemplate(
      touchpointData.patientProtocol.id
    );
    const canGenerateWithoutTranscript = protocolData
      ? canGenerateTcmOutreachDocumentation({
          template: protocolData.template,
          outcome: checklist?.outcome,
          status: touchpointData.scheduledTouchpoint.status,
        })
      : false;

    res.json({
      scheduledTouchpoint: touchpointData.scheduledTouchpoint,
      touchpoint: mergedTouchpoint,
      patientProtocol: touchpointData.patientProtocol,
      patient: touchpointData.patient,
      checklist: checklist || null,
      transcript: transcript || null,
      careManagementNote: checklist?.careManagementNote || null,
      documentation: {
        isTcmProtocol: Boolean(
          protocolData && isTcmProtocol(protocolData.template.escalationRules as any)
        ),
        canGenerateWithoutTranscript,
        noteGenerationMode: canGenerateWithoutTranscript ? 'deterministic' : 'llm',
      },
    });
  } catch (error) {
    logger.error('Error fetching touchpoint details', error);
    res.status(500).json({ error: 'Failed to fetch touchpoint details' });
  }
});

/**
 * GET /api/protocols/touchpoints/:touchpointId/documentation
 * Get full documentation for a touchpoint (transcript + care management note)
 */
router.get(
  '/touchpoints/:touchpointId/documentation',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { touchpointId } = req.params;

      // Get checklist for this touchpoint
      const checklist =
        await interactionChecklistRepository.findByScheduledTouchpointId(touchpointId);
      if (!checklist) {
        res.status(404).json({ error: 'No interaction found for this touchpoint' });
        return;
      }

      // Get transcript if available
      let transcript = null;
      if (checklist.transcriptId) {
        const transcriptRepository = (
          await import('../../../../packages/storage/src/repositories/transcript-repository')
        ).transcriptRepository;
        transcript = await transcriptRepository.findById(checklist.transcriptId);
      }

      res.json({
        touchpointId,
        checklistId: checklist.id,
        transcript: transcript
          ? {
              id: transcript.id,
              messages: transcript.messages,
              startedAt: transcript.startedAt,
              updatedAt: transcript.updatedAt,
            }
          : null,
        careManagementNote: checklist.careManagementNote || null,
        outcome: checklist.outcome,
        severity: checklist.severity,
        overallScore: checklist.overallScore,
      });
    } catch (error) {
      logger.error('Error fetching touchpoint documentation', error);
      res.status(500).json({ error: 'Failed to fetch touchpoint documentation' });
    }
  }
);

/**
 * POST /api/protocols/touchpoints/:touchpointId/generate-note
 * Generate a care management note from the touchpoint's transcript
 */
router.post(
  '/touchpoints/:touchpointId/generate-note',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { touchpointId } = req.params;

      // Get touchpoint details to get patient info
      const touchpointData =
        await patientProtocolRepository.findScheduledTouchpointWithDetails(touchpointId);
      if (!touchpointData) {
        res.status(404).json({ error: 'Touchpoint not found' });
        return;
      }

      const protocolData = await patientProtocolRepository.findWithTemplate(
        touchpointData.patientProtocol.id
      );
      if (!protocolData) {
        res.status(404).json({ error: 'Patient protocol not found' });
        return;
      }

      // Get checklist for this touchpoint
      const checklist =
        await interactionChecklistRepository.findByScheduledTouchpointId(touchpointId);
      if (!checklist) {
        res.status(404).json({ error: 'No interaction found for this touchpoint' });
        return;
      }

      if (
        canGenerateTcmOutreachDocumentation({
          template: protocolData.template,
          outcome: checklist.outcome,
          status: touchpointData.scheduledTouchpoint.status,
        })
      ) {
        const result = await generateAndPersistTcmOutreachDocumentation({
          patientProtocolId: touchpointData.patientProtocol.id,
          scheduledTouchpointId: touchpointId,
          checklistId: checklist.id,
          executedAt:
            checklist.completedAt || touchpointData.scheduledTouchpoint.executedAt || new Date(),
          outcome: checklist.outcome as 'no_answer' | 'busy' | 'failed' | 'voicemail',
        });

        res.json({
          success: true,
          careManagementNote: result.note,
          checklistId: checklist.id,
        });
        return;
      }

      // Get transcript
      if (!checklist.transcriptId) {
        res.status(400).json({ error: 'No transcript available for this interaction' });
        return;
      }

      const transcriptRepository = (
        await import('../../../../packages/storage/src/repositories/transcript-repository')
      ).transcriptRepository;
      const transcript = await transcriptRepository.findById(checklist.transcriptId);
      if (!transcript) {
        res.status(404).json({ error: 'Transcript not found' });
        return;
      }

      // Check if there are actual conversation messages
      const hasConversation =
        Array.isArray(transcript.messages) &&
        transcript.messages.some(
          (m: { role: string }) => m.role === 'user' || m.role === 'assistant'
        );

      if (!hasConversation) {
        res.status(400).json({ error: 'Transcript has no conversation messages' });
        return;
      }

      // Get patient
      const patient = await patientRepository.findById(touchpointData.patient.id);
      if (!patient) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }

      // Generate the care management note
      const { generateCareManagementNote } = await import('../llm/care-documentation');
      const touchpointDefinition = getTouchpointDefinition(
        touchpointData.scheduledTouchpoint,
        touchpointData.touchpoint || undefined
      );
      const channel = touchpointDefinition.channel === 'call' ? 'voice' : 'sms';
      const outcome = checklist.outcome === 'completed' ? 'completed' : 'no-contact';

      logger.info('Generating care management note', {
        touchpointId,
        checklistId: checklist.id,
        patientId: patient.id,
      });

      const note = await generateCareManagementNote({
        patient,
        transcript,
        channel: channel as 'sms' | 'voice',
        outcome: outcome as 'completed' | 'no-contact',
        startedAt: checklist.startedAt || new Date(),
        endedAt: checklist.completedAt || new Date(),
        careManagerName: 'AI Care Companion',
      });

      // Save the note to the checklist
      await interactionChecklistRepository.saveCareManagementNote(checklist.id, note);

      logger.info('Care management note generated and saved', {
        touchpointId,
        checklistId: checklist.id,
        noteLength: note.length,
      });

      res.json({
        success: true,
        careManagementNote: note,
        checklistId: checklist.id,
      });
    } catch (error) {
      logger.error('Error generating care management note', error);
      res.status(500).json({ error: 'Failed to generate care management note' });
    }
  }
);

// ============================================================================
// INTERACTION SCORECARDS
// ============================================================================

/**
 * GET /api/protocols/interactions/:checklistId/scorecard
 * Get scorecard for a specific interaction
 */
router.get(
  '/interactions/:checklistId/scorecard',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { checklistId } = req.params;

      const scorecard = await interactionChecklistRepository.getScorecard(checklistId);
      if (!scorecard) {
        res.status(404).json({ error: 'Interaction not found' });
        return;
      }

      res.json(scorecard);
    } catch (error) {
      logger.error('Error fetching scorecard', error);
      res.status(500).json({ error: 'Failed to fetch scorecard' });
    }
  }
);

/**
 * POST /api/protocols/interactions/:checklistId/scorecard/compute
 * Force recompute scorecard for an interaction
 */
router.post(
  '/interactions/:checklistId/scorecard/compute',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { checklistId } = req.params;

      // Recompute and save the scorecard
      const scorecard = await interactionChecklistRepository.computeAndSaveScorecard(checklistId);
      if (!scorecard) {
        res.status(404).json({ error: 'Interaction not found' });
        return;
      }

      res.json({
        success: true,
        scorecard,
      });
    } catch (error) {
      logger.error('Error recomputing scorecard', error);
      res.status(500).json({ error: 'Failed to recompute scorecard' });
    }
  }
);

/**
 * GET /api/protocols/patients/:patientId/interactions
 * Get all interactions for a patient
 */
router.get(
  '/patients/:patientId/interactions',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { patientId } = req.params;
      const { limit } = req.query;

      const interactions = await interactionChecklistRepository.findByPatientId(patientId);

      // Apply limit if specified
      const limitedInteractions = limit
        ? interactions.slice(0, parseInt(limit as string))
        : interactions;

      res.json({
        patientId,
        total: interactions.length,
        interactions: limitedInteractions,
      });
    } catch (error) {
      logger.error('Error fetching patient interactions', error);
      res.status(500).json({ error: 'Failed to fetch patient interactions' });
    }
  }
);

// ============================================================================
// PROTOCOL STATUS MANAGEMENT
// ============================================================================

/**
 * PATCH /api/protocols/:id/pause
 * Pause a protocol
 */
router.patch('/:id/pause', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const updated = await patientProtocolRepository.pause(id);
    logger.info('Protocol paused', { id });

    res.json(updated);
  } catch (error) {
    logger.error('Error pausing protocol', error);
    res.status(500).json({ error: 'Failed to pause protocol' });
  }
});

/**
 * PATCH /api/protocols/:id/resume
 * Resume a paused protocol
 */
router.patch('/:id/resume', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const updated = await patientProtocolRepository.resume(id);
    logger.info('Protocol resumed', { id });

    res.json(updated);
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error resuming protocol', error);
    res.status(500).json({ error: 'Failed to resume protocol' });
  }
});

/**
 * PATCH /api/protocols/:id/cancel
 * Cancel a protocol
 */
router.patch('/:id/cancel', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    // Cancels the pending touchpoints, then clears the patient's status label
    // when no active protocol remains (lib/assign-protocol.ts, shared).
    const updated = await cancelPatientProtocol(id, reason || 'Cancelled by user');

    res.json(updated);
  } catch (error) {
    logger.error('Error cancelling protocol', error);
    res.status(500).json({ error: 'Failed to cancel protocol' });
  }
});

/**
 * POST /api/protocols/:id/start-engagement
 * Start engagement for a protocol (trigger Day 0 touchpoints)
 */
router.post('/:id/start-engagement', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // Verify protocol exists
    const protocol = await patientProtocolRepository.findById(id);
    if (!protocol) {
      res.status(404).json({ error: 'Protocol not found' });
      return;
    }

    // Verify protocol is active
    if (protocol.status !== 'active') {
      res.status(400).json({
        error: 'Protocol is not active',
        message: `Cannot start engagement for protocol with status: ${protocol.status}`,
      });
      return;
    }

    // Execute protocol sequence (all touchpoints fire sequentially)
    const { executeProtocolSequence } = await import(
      '../../../../packages/scheduler/src/protocol-executor'
    );
    const result = await executeProtocolSequence(id);

    logger.info('Protocol engagement started', {
      protocolId: id,
      executed: result.executed,
      errors: result.errors,
      waitingForCall: result.waitingForCall,
    });

    res.json({
      success: result.executed > 0,
      executed: result.executed,
      errors: result.errors,
      waitingForCall: result.waitingForCall,
    });
  } catch (error) {
    logger.error('Error starting protocol engagement', error);
    res.status(500).json({ error: 'Failed to start engagement' });
  }
});

/**
 * GET /api/protocols/patients/:patientId/summary
 * (Already defined above)
 */

// (active-all route moved above /:id route to avoid conflict)

/**
 * POST /api/protocols/:id/touchpoints
 * Add a new touchpoint to an existing protocol
 */
router.post('/:id/touchpoints', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { channel, scheduledAt, purpose, messageTemplate, promptOverride } = req.body;

    // Validate required fields
    if (!channel || !scheduledAt || !purpose) {
      res.status(400).json({
        error: 'Missing required fields',
        message: 'channel, scheduledAt, and purpose are required',
      });
      return;
    }

    // Validate channel
    if (!['call', 'sms'].includes(channel)) {
      res.status(400).json({
        error: 'Invalid channel',
        message: 'channel must be "call" or "sms"',
      });
      return;
    }

    // Verify protocol exists
    const protocol = await patientProtocolRepository.findById(id);
    if (!protocol) {
      res.status(404).json({ error: 'Protocol not found' });
      return;
    }

    // Add the touchpoint
    const touchpoint = await patientProtocolRepository.addTouchpointToProtocol(id, {
      channel,
      scheduledAt: new Date(scheduledAt),
      purpose,
      messageTemplate,
      promptOverride,
    });

    logger.info('Added touchpoint to protocol', {
      protocolId: id,
      touchpointId: touchpoint.id,
    });

    res.status(201).json({
      success: true,
      touchpoint,
    });
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error adding touchpoint to protocol', error);
    res.status(500).json({ error: 'Failed to add touchpoint' });
  }
});

/**
 * DELETE /api/protocols/touchpoints/:touchpointId
 * Delete a scheduled touchpoint (only pending ones can be deleted)
 */
router.delete('/touchpoints/:touchpointId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { touchpointId } = req.params;

    const result = await patientProtocolRepository.deleteTouchpoint(touchpointId);

    if (!result.success) {
      res.status(400).json({ error: result.message });
      return;
    }

    logger.info('Deleted touchpoint', { touchpointId });
    res.json({ success: true, message: result.message });
  } catch (error) {
    logger.error('Error deleting touchpoint', error);
    res.status(500).json({ error: 'Failed to delete touchpoint' });
  }
});

// ============================================================================
// INTERACTION SUMMARY & ACTIONS (Symptom Follow-Up Workflow)
// ============================================================================

/**
 * GET /api/protocols/interactions/:checklistId/summary
 * Returns full summary data for a completed interaction:
 * checklist, transcript, escalation events, scoring, care note
 */
router.get(
  '/interactions/:checklistId/summary',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { checklistId } = req.params;
      const checklist = await interactionChecklistRepository.findById(checklistId);
      if (!checklist) {
        res.status(404).json({ error: 'Interaction checklist not found' });
        return;
      }

      // Load related data in parallel
      const [patient, escalationEventsData, actionsData] = await Promise.all([
        patientRepository.findById(checklist.patientId),
        (async () => {
          const { escalationEventRepository } = await import(
            '../../../../packages/storage/src/repositories/escalation-event-repository'
          );
          return escalationEventRepository.findByChecklistId(checklistId);
        })(),
        (async () => {
          const { pendingItemRepository } = await import(
            '../../../../packages/storage/src/repositories/pending-item-repository'
          );
          return pendingItemRepository.findByInteractionChecklistId(checklistId);
        })(),
      ]);

      // Load transcript if available
      let transcript = null;
      if (checklist.transcriptId) {
        const { transcriptRepository } = await import(
          '../../../../packages/storage/src/repositories/transcript-repository'
        );
        transcript = await transcriptRepository.findById(checklist.transcriptId);
      }

      // Load protocol info if available
      let protocolInfo = null;
      if (checklist.patientProtocolId) {
        const patientProtocol = await patientProtocolRepository.findById(
          checklist.patientProtocolId
        );
        if (patientProtocol) {
          const template = await protocolTemplateRepository.findById(patientProtocol.templateId);
          protocolInfo = {
            protocolName: template?.name || 'Unknown Protocol',
            protocolStatus: patientProtocol.status,
            assignedAt: patientProtocol.createdAt,
          };
        }
      }

      res.json({
        checklist,
        patient: patient
          ? {
              id: patient.id,
              firstName: patient.firstName,
              lastName: patient.lastName,
              phone: patient.phone,
            }
          : null,
        transcript: transcript
          ? {
              id: transcript.id,
              messages: transcript.messages,
              startedAt: transcript.startedAt,
            }
          : null,
        protocolInfo,
        escalationEvents: escalationEventsData,
        actions: actionsData,
      });
    } catch (error) {
      logger.error('Error fetching interaction summary', error);
      res.status(500).json({ error: 'Failed to fetch interaction summary' });
    }
  }
);

/**
 * POST /api/protocols/interactions/:checklistId/ask
 * Q&A about a call — sends transcript + question to LLM, returns answer
 */
router.post('/interactions/:checklistId/ask', requireAuth, async (req: Request, res: Response) => {
  try {
    const { checklistId } = req.params;
    const { question } = req.body;

    if (!question || typeof question !== 'string') {
      res.status(400).json({ error: 'Question is required' });
      return;
    }

    const checklist = await interactionChecklistRepository.findById(checklistId);
    if (!checklist) {
      res.status(404).json({ error: 'Interaction checklist not found' });
      return;
    }

    // Load transcript
    let transcriptText = '';
    if (checklist.transcriptId) {
      const { transcriptRepository } = await import(
        '../../../../packages/storage/src/repositories/transcript-repository'
      );
      const transcript = await transcriptRepository.findById(checklist.transcriptId);
      if (transcript?.messages) {
        transcriptText = (transcript.messages as Array<{ role?: string; content?: string }>)
          .map((m) => `${m.role || 'unknown'}: ${m.content || ''}`)
          .join('\n');
      }
    }

    // Build context from checklist data
    const checklistContext = [
      `Outcome: ${checklist.outcome || 'unknown'}`,
      `Severity: ${checklist.severity || 'unknown'}`,
      `Completion Rate: ${checklist.completionRate || 'unknown'}%`,
      checklist.careManagementNote ? `Care Note: ${checklist.careManagementNote}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    // Call LLM with transcript + question
    const { createOpenAIClient } = await import('../../../../packages/models/src/openai-client');
    const openai = createOpenAIClient('call_review_answer');

    const response = await openai.chat({
      feature: 'call_review_answer',
      messages: [
        {
          role: 'system',
          content: `You are a clinical assistant helping a care manager review a patient call. Answer the question based ONLY on the provided transcript and checklist data. Be concise and factual. If the answer is not in the data, say so.

CHECKLIST DATA:
${checklistContext}

TRANSCRIPT:
${transcriptText || '(No transcript available)'}`,
        },
        {
          role: 'user',
          content: question,
        },
      ],
      temperature: 0.3,
      maxTokens: 500,
    });

    const answer = response.message?.content || 'Unable to generate an answer.';

    res.json({ answer, question });
  } catch (error) {
    logger.error('Error answering interaction question', error);
    res.status(500).json({ error: 'Failed to process question' });
  }
});

/**
 * POST /api/protocols/interactions/:checklistId/actions
 * Create an action task (pending item) linked to this interaction
 */
router.post(
  '/interactions/:checklistId/actions',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { checklistId } = req.params;
      const { type, description } = req.body;

      const validTypes = [
        'reschedule',
        'call_pcp',
        'call_labs',
        'assign_protocol',
        'follow_up_call',
      ];
      if (!type || !validTypes.includes(type)) {
        res
          .status(400)
          .json({ error: `Invalid action type. Must be one of: ${validTypes.join(', ')}` });
        return;
      }

      const checklist = await interactionChecklistRepository.findById(checklistId);
      if (!checklist) {
        res.status(404).json({ error: 'Interaction checklist not found' });
        return;
      }

      const { pendingItemRepository } = await import(
        '../../../../packages/storage/src/repositories/pending-item-repository'
      );

      const item = await pendingItemRepository.create({
        patientId: checklist.patientId,
        itemType: type,
        description: description || `Action: ${type.replace(/_/g, ' ')}`,
        status: 'pending',
        interactionChecklistId: checklistId,
      });

      logger.info('Created action task from interaction', {
        checklistId,
        type,
        itemId: item.id,
      });

      res.status(201).json(item);
    } catch (error) {
      logger.error('Error creating action task', error);
      res.status(500).json({ error: 'Failed to create action task' });
    }
  }
);

/**
 * GET /api/protocols/interactions/:checklistId/actions
 * List action tasks for an interaction
 */
router.get(
  '/interactions/:checklistId/actions',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { checklistId } = req.params;
      const { pendingItemRepository } = await import(
        '../../../../packages/storage/src/repositories/pending-item-repository'
      );
      const items = await pendingItemRepository.findByInteractionChecklistId(checklistId);
      res.json(items);
    } catch (error) {
      logger.error('Error fetching action tasks', error);
      res.status(500).json({ error: 'Failed to fetch action tasks' });
    }
  }
);

/**
 * GET /api/protocols/interactions/:checklistId/escalation-events
 * List escalation SMS events for an interaction
 */
router.get(
  '/interactions/:checklistId/escalation-events',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { checklistId } = req.params;
      const { escalationEventRepository } = await import(
        '../../../../packages/storage/src/repositories/escalation-event-repository'
      );
      const events = await escalationEventRepository.findByChecklistId(checklistId);
      res.json(events);
    } catch (error) {
      logger.error('Error fetching escalation events', error);
      res.status(500).json({ error: 'Failed to fetch escalation events' });
    }
  }
);

export default router;
