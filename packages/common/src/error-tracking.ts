/**
 * Error Tracking Module
 * Provides a centralized error tracking interface that can be connected to
 * external monitoring services (Sentry, Datadog, etc.) in production.
 */

import { createLogger } from './logger';

const logger = createLogger('error-tracking');

export interface ErrorContext {
  userId?: string;
  patientId?: string;
  sessionId?: string;
  action?: string;
  [key: string]: unknown;
}

export interface ErrorTrackingConfig {
  dsn?: string;
  environment?: string;
  release?: string;
  enabled?: boolean;
}

// Tracking callback type for external integrations
type ErrorCaptureCallback = (error: Error, context?: ErrorContext) => void;

// Registered error capture handlers
const errorHandlers: ErrorCaptureCallback[] = [];

// Whether tracking is initialized
let isInitialized = false;

/**
 * Initialize error tracking with configuration
 * In production, this would connect to Sentry/Datadog/etc.
 */
export function initErrorTracking(config: ErrorTrackingConfig): void {
  if (isInitialized) {
    logger.warn('Error tracking already initialized');
    return;
  }

  // Example: Initialize Sentry (when DSN is provided)
  // if (config.dsn) {
  //   Sentry.init({
  //     dsn: config.dsn,
  //     environment: config.environment || process.env.NODE_ENV,
  //     release: config.release,
  //   });
  // }

  isInitialized = true;
  logger.info('Error tracking initialized', {
    environment: config.environment || process.env.NODE_ENV,
    enabled: config.enabled !== false,
  });
}

/**
 * Register a custom error capture handler
 * Use this to connect to external monitoring services
 */
export function registerErrorHandler(handler: ErrorCaptureCallback): void {
  errorHandlers.push(handler);
  logger.debug('Error handler registered', { totalHandlers: errorHandlers.length });
}

/**
 * Capture an exception for tracking
 * This is the main entry point for error reporting
 */
export function captureException(error: Error, context?: ErrorContext): void {
  // Always log the error locally
  logger.error('Captured exception', error, context);

  // Call all registered handlers
  for (const handler of errorHandlers) {
    try {
      handler(error, context);
    } catch (handlerError) {
      // Don't let handler errors break the flow
      logger.warn('Error handler failed', { 
        handlerError: (handlerError as Error).message 
      });
    }
  }

  // Example: Report to Sentry
  // if (isInitialized && Sentry) {
  //   Sentry.withScope((scope) => {
  //     if (context?.userId) scope.setUser({ id: context.userId });
  //     if (context?.patientId) scope.setTag('patientId', context.patientId);
  //     if (context?.sessionId) scope.setTag('sessionId', context.sessionId);
  //     if (context?.action) scope.setTag('action', context.action);
  //     Sentry.captureException(error);
  //   });
  // }
}

/**
 * Capture a message (non-exception) for tracking
 * Useful for logging important events or warnings
 */
export function captureMessage(
  message: string, 
  level: 'info' | 'warning' | 'error' = 'info',
  context?: ErrorContext
): void {
  // Log locally based on level
  switch (level) {
    case 'error':
      logger.error(message, undefined, context);
      break;
    case 'warning':
      logger.warn(message, context);
      break;
    default:
      logger.info(message, context);
  }

  // Example: Report to Sentry
  // if (isInitialized && Sentry) {
  //   Sentry.withScope((scope) => {
  //     if (context) Object.entries(context).forEach(([k, v]) => scope.setExtra(k, v));
  //     Sentry.captureMessage(message, level);
  //   });
  // }
}

/**
 * Create an Express error handling middleware
 * Use as the last middleware to catch unhandled errors
 */
export function createErrorHandlerMiddleware() {
  return (
    err: Error, 
    req: { path: string; method: string; ip?: string; user?: { id: string } }, 
    res: { status: (code: number) => { json: (body: unknown) => void }; headersSent: boolean },
    next: (err?: Error) => void
  ) => {
    // Capture the error with request context
    captureException(err, {
      action: `${req.method} ${req.path}`,
      userId: req.user?.id,
    });

    // If headers already sent, delegate to default handler
    if (res.headersSent) {
      return next(err);
    }

    // Send error response
    res.status(500).json({
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? err.message : undefined,
    });
  };
}

/**
 * Wrap an async function with error capturing
 * Useful for wrapping route handlers or background tasks
 */
export function withErrorCapture<T extends (...args: unknown[]) => Promise<unknown>>(
  fn: T, 
  context?: ErrorContext
): T {
  return (async (...args: unknown[]) => {
    try {
      return await fn(...args);
    } catch (error) {
      captureException(error as Error, context);
      throw error;
    }
  }) as T;
}

