import { Router } from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('langsmith-api');

export const langsmithRouter = Router();

const LANGSMITH_API_BASE = 'https://api.smith.langchain.com/api/v1';

/**
 * GET /api/langsmith/runs - Fetch latest runs from LangSmith
 */
langsmithRouter.get('/runs', async (req: Request, res: Response) => {
  try {
    logger.info('LangSmith /runs endpoint hit', {
      method: req.method,
      query: req.query
    });

    // Support both LANGCHAIN_API_KEY and LANGSMITH_API_KEY
    const apiKey = process.env.LANGCHAIN_API_KEY || process.env.LANGSMITH_API_KEY;

    if (!apiKey) {
      logger.error('No API key found');
      res.status(500).json({
        error: 'LangSmith API key not configured',
        message: 'LANGCHAIN_API_KEY or LANGSMITH_API_KEY environment variable is not set'
      });
      return;
    }

    // Extract query parameters
    const limit = parseInt(req.query.limit as string) || 20;
    const offset = parseInt(req.query.offset as string) || 0;
    const projectName = req.query.project as string || process.env.LANGCHAIN_PROJECT;

    // LangSmith requires at least one filter: session, id, parent_run, trace, or reference_example
    // We'll default to an empty session array which returns recent runs
    const url = `${LANGSMITH_API_BASE}/runs/query`;

    const requestBody: any = {
      limit: Math.min(limit, 100),
      offset: offset,
      // Satisfy API requirement by including session filter
      session: projectName ? [projectName] : null,
    };

    // Remove null session if no project specified - use empty trace instead
    if (!projectName) {
      delete requestBody.session;
      requestBody.trace = null; // This should return all recent runs
    }

    logger.info('Fetching LangSmith runs', { url, limit, offset, projectName, body: requestBody });

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('LangSmith API error', {
        status: response.status,
        statusText: response.statusText,
        error: errorText
      });
      res.status(response.status).json({
        error: 'Failed to fetch runs from LangSmith',
        details: errorText
      });
      return;
    }

    const data = await response.json();

    logger.info('Successfully fetched LangSmith runs', {
      count: Array.isArray(data) ? data.length : 'unknown'
    });

    res.json(data);
  } catch (error: any) {
    logger.error('Failed to fetch LangSmith runs', { error: error.message });
    res.status(500).json({
      error: 'Failed to fetch runs from LangSmith',
      message: error.message
    });
  }
});

/**
 * GET /api/langsmith/runs/:runId - Fetch specific run details
 */
langsmithRouter.get('/runs/:runId', async (req: Request, res: Response) => {
  try {
    const apiKey = process.env.LANGCHAIN_API_KEY || process.env.LANGSMITH_API_KEY;

    if (!apiKey) {
      res.status(500).json({
        error: 'LangSmith API key not configured'
      });
      return;
    }

    const { runId } = req.params;
    const url = `${LANGSMITH_API_BASE}/runs/${runId}`;

    logger.info('Fetching LangSmith run details', { runId });

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('LangSmith API error', {
        status: response.status,
        error: errorText
      });
      res.status(response.status).json({
        error: 'Failed to fetch run details',
        details: errorText
      });
      return;
    }

    const data = await response.json();
    res.json(data);
  } catch (error: any) {
    logger.error('Failed to fetch LangSmith run details', { error: error.message });
    res.status(500).json({
      error: 'Failed to fetch run details',
      message: error.message
    });
  }
});

/**
 * GET /api/langsmith/datasets - Fetch datasets from LangSmith
 */
langsmithRouter.get('/datasets', async (req: Request, res: Response) => {
  try {
    const apiKey = process.env.LANGCHAIN_API_KEY || process.env.LANGSMITH_API_KEY;

    if (!apiKey) {
      res.status(500).json({
        error: 'LangSmith API key not configured'
      });
      return;
    }

    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    const url = `${LANGSMITH_API_BASE}/datasets?limit=${limit}&offset=${offset}`;

    logger.info('Fetching LangSmith datasets', { url, limit, offset });

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('LangSmith API error', {
        status: response.status,
        error: errorText
      });
      res.status(response.status).json({
        error: 'Failed to fetch datasets from LangSmith',
        details: errorText
      });
      return;
    }

    const data = await response.json();

    logger.info('Successfully fetched LangSmith datasets', {
      count: Array.isArray(data) ? data.length : 'unknown'
    });

    res.json(data);
  } catch (error: any) {
    logger.error('Failed to fetch LangSmith datasets', { error: error.message });
    res.status(500).json({
      error: 'Failed to fetch datasets from LangSmith',
      message: error.message
    });
  }
});

/**
 * GET /api/langsmith/sessions/:sessionId/runs - Fetch runs for a specific session with feedback scores
 */
langsmithRouter.get('/sessions/:sessionId/runs', async (req: Request, res: Response) => {
  try {
    const apiKey = process.env.LANGCHAIN_API_KEY || process.env.LANGSMITH_API_KEY;

    if (!apiKey) {
      res.status(500).json({
        error: 'LangSmith API key not configured'
      });
      return;
    }

    const { sessionId } = req.params;
    const limit = parseInt(req.query.limit as string) || 100;
    const offset = parseInt(req.query.offset as string) || 0;

    const url = `${LANGSMITH_API_BASE}/runs/query`;

    const requestBody = {
      limit: Math.min(limit, 100),
      offset: offset,
      session: [sessionId],
    };

    logger.info('Fetching runs for session', { sessionId, url, body: requestBody });

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('LangSmith API error', {
        status: response.status,
        error: errorText
      });
      res.status(response.status).json({
        error: 'Failed to fetch runs for session',
        details: errorText
      });
      return;
    }

    const data: any = await response.json();

    logger.info('Successfully fetched runs for session', {
      sessionId,
      count: Array.isArray(data.runs) ? data.runs.length : 'unknown'
    });

    res.json(data);
  } catch (error: any) {
    logger.error('Failed to fetch runs for session', { error: error.message });
    res.status(500).json({
      error: 'Failed to fetch runs for session',
      message: error.message
    });
  }
});

/**
 * GET /api/langsmith/sessions - Fetch experiments/sessions from LangSmith
 */
langsmithRouter.get('/sessions', async (req: Request, res: Response) => {
  try {
    const apiKey = process.env.LANGCHAIN_API_KEY || process.env.LANGSMITH_API_KEY;

    if (!apiKey) {
      res.status(500).json({
        error: 'LangSmith API key not configured'
      });
      return;
    }

    const limit = parseInt(req.query.limit as string) || 20;
    const offset = parseInt(req.query.offset as string) || 0;

    const queryParams = new URLSearchParams({
      limit: Math.min(limit, 100).toString(),
      offset: offset.toString(),
    });

    const url = `${LANGSMITH_API_BASE}/sessions?${queryParams.toString()}`;

    logger.info('Fetching LangSmith sessions', { url, limit, offset });

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('LangSmith API error', {
        status: response.status,
        error: errorText
      });
      res.status(response.status).json({
        error: 'Failed to fetch sessions from LangSmith',
        details: errorText
      });
      return;
    }

    const data = await response.json();

    logger.info('Successfully fetched LangSmith sessions', {
      count: Array.isArray(data) ? data.length : 'unknown'
    });

    res.json(data);
  } catch (error: any) {
    logger.error('Failed to fetch LangSmith sessions', { error: error.message });
    res.status(500).json({
      error: 'Failed to fetch sessions from LangSmith',
      message: error.message
    });
  }
});
