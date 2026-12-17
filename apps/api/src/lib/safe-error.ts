/**
 * Small wrapper around res.status().json() for 5xx responses.
 *
 * Historically we returned `error instanceof Error ? error.message : 'Unknown error'`
 * to the client. That leaks internal stack/database/library error strings. This
 * helper instead:
 *   - Always logs the full error server-side.
 *   - Always returns a static, user-safe `publicMessage` to the client.
 *   - Only surfaces raw error details when NODE_ENV !== 'production'.
 *
 * Use this for ALL 5xx responses going forward.
 */
import type { Response } from 'express';
import type { Logger } from '../../../../packages/common/src/logger';

export interface SafeErrorOptions {
  status?: number;
  publicMessage: string;
  logMessage: string;
  logger: Logger;
  error: unknown;
  context?: Record<string, unknown>;
}

export function safeError(res: Response, options: SafeErrorOptions): void {
  const status = options.status ?? 500;
  const { publicMessage, logMessage, logger, error, context } = options;

  logger.error(logMessage, error instanceof Error ? error : new Error(String(error)), context);

  const body: Record<string, unknown> = {
    error: publicMessage,
  };

  // In non-production, include a debug field so local dev still gets stack context.
  if (process.env.NODE_ENV !== 'production') {
    body.debug = error instanceof Error ? error.message : String(error);
  }

  res.status(status).json(body);
}
