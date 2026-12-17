import express from 'express';
import { registerPatientParamScopeGuard } from '../middleware/org-scope';
import { requireAuth } from '../middleware/auth';
import { createLogger } from '../../../../packages/common/src/logger';
import { campaignRepository } from '../../../../packages/storage/src/repositories/campaign-repository';
import { patientCampaignRepository } from '../../../../packages/storage/src/repositories/patient-campaign-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { buildScheduledInterventionsFromSteps, mapDbStepToApi } from '../lib/campaign-scheduler';
import { sendIfOutreachStopped } from '../lib/contact-refusal';

const logger = createLogger('campaign-routes');
const router = express.Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(router);


type IncomingStep = {
  id?: string;
  type: 'call' | 'sms' | 'email';
  stepOrder?: number;
  timing?: {
    delayFromStart?: number;
    timeOfDay?: string | null;
    timezoneAware?: boolean;
  };
  content?: Record<string, any>;
  conditions?: Record<string, any>;
};

function normalizeStep(step: IncomingStep, idx: number) {
  const timing = step.timing || {};
  return {
    type: step.type,
    delayFromStart: Number(timing.delayFromStart ?? 0),
    timeOfDay: timing.timeOfDay,
    timezoneAware: !!timing.timezoneAware,
    content: step.content || {},
    conditions: step.conditions || null,
    stepOrder: step.stepOrder ?? idx,
  };
}

type ApiStep = ReturnType<typeof mapDbStepToApi>;

function toApiCampaign(campaign: any) {
  const steps = (campaign.steps || [])
    .map(mapDbStepToApi)
    .sort((a: ApiStep, b: ApiStep) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0));
  return { ...campaign, steps };
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const includeInactive = req.query.includeInactive === 'true';
    const campaigns = await campaignRepository.list(includeInactive);
    res.json(campaigns.map(toApiCampaign));
  } catch (error) {
    logger.error('Error listing campaigns', error);
    res.status(500).json({ error: 'Failed to list campaigns' });
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const campaign = await campaignRepository.findById(req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' });
      return;
    }
    res.json(toApiCampaign(campaign));
  } catch (error) {
    logger.error('Error fetching campaign', error);
    res.status(500).json({ error: 'Failed to fetch campaign' });
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    const { name, description, steps } = req.body;

    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }

    const normalizedSteps = Array.isArray(steps) ? steps.map((s: IncomingStep, idx: number) => normalizeStep(s, idx)) : [];

    const created = await campaignRepository.create({
      name,
      description,
      createdBy: req.user?.id,
      steps: normalizedSteps,
    });

    res.status(201).json(toApiCampaign(created));
  } catch (error) {
    logger.error('Error creating campaign', error);
    res.status(500).json({ error: 'Failed to create campaign' });
  }
});

router.put('/:id', requireAuth, async (req, res) => {
  try {
    const { name, description, steps, isActive } = req.body;

    const normalizedSteps = Array.isArray(steps) ? steps.map((s: IncomingStep, idx: number) => normalizeStep(s, idx)) : undefined;

    const updated = await campaignRepository.update(req.params.id, {
      name,
      description,
      isActive,
      steps: normalizedSteps,
    });

    res.json(toApiCampaign(updated));
  } catch (error) {
    logger.error('Error updating campaign', error);
    res.status(500).json({ error: 'Failed to update campaign' });
  }
});

router.post('/:id/assign', requireAuth, async (req, res) => {
  try {
    const { patientId, startDate } = req.body;
    const campaignId = req.params.id;

    if (!patientId) {
      res.status(400).json({ error: 'patientId is required' });
      return;
    }

    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const campaign = await campaignRepository.findById(campaignId);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' });
      return;
    }

    const start = startDate ? new Date(startDate) : new Date();

    const assignment = await patientCampaignRepository.assignCampaign({
      patientId,
      campaignId,
      startDate: start,
      assignedBy: req.user?.id,
    });

    const schedule = buildScheduledInterventionsFromSteps(campaign.steps || [], start);
    const scheduled = await patientCampaignRepository.addScheduledInterventions(
      assignment.id,
      schedule.map((item) => ({
        stepId: item.stepId,
        type: item.type,
        scheduledAt: item.scheduledAt,
        status: item.status,
        content: item.content,
        conditions: item.conditions,
      }))
    );

    res.status(201).json({
      assignment,
      scheduled,
    });
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error assigning campaign', error);
    res.status(500).json({ error: 'Failed to assign campaign' });
  }
});

router.get('/assignments/by-patient/:patientId', requireAuth, async (req, res) => {
  try {
    const assignments = await patientCampaignRepository.findByPatientId(req.params.patientId);
    const detailed = await Promise.all(
      assignments.map(async (assignment) => {
        const scheduled = await patientCampaignRepository.findScheduledInterventions(assignment.id);
        return { assignment, scheduled };
      })
    );
    res.json(detailed);
  } catch (error) {
    logger.error('Error loading patient assignments', error);
    res.status(500).json({ error: 'Failed to load assignments' });
  }
});

router.patch('/assignments/:id/status', requireAuth, async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) {
      res.status(400).json({ error: 'status is required' });
      return;
    }

    const updated = await patientCampaignRepository.updateStatus(req.params.id, status);
    res.json(updated);
  } catch (error) {
    logger.error('Error updating assignment status', error);
    res.status(500).json({ error: 'Failed to update assignment status' });
  }
});

router.patch('/scheduled/:id/status', requireAuth, async (req, res) => {
  try {
    const { status, result } = req.body;
    if (!status) {
      res.status(400).json({ error: 'status is required' });
      return;
    }

    const updated = await patientCampaignRepository.updateScheduledIntervention(req.params.id, {
      status,
      // Nov 23, 2026 (code review): setting a row back to 'pending' clears the
      // send claim (executedAt). The executor skips claimed rows, so a
      // re-enabled skipped intervention used to stay unsent forever.
      executedAt: status === 'completed' ? new Date() : status === 'pending' ? null : undefined,
      result,
    });

    res.json(updated);
  } catch (error) {
    logger.error('Error updating scheduled intervention status', error);
    res.status(500).json({ error: 'Failed to update scheduled intervention' });
  }
});

export { router as campaignRoutes };
