/**
 * Structured logging utility with correlation IDs
 * Includes in-memory buffer for debugging production issues
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { appendLogLine } from './log-file';

// Simple circular buffer to hold recent logs
const LOG_BUFFER_SIZE = 100;
const logBuffer: string[] = [];

export type LogContext = {
  channel?: string;
  sessionId?: string;
  callSid?: string;
  [key: string]: unknown;
};

export type StructuredLogEntry = {
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
  context: string;
  message: string;
  data?: Record<string, unknown>;
  raw: string;
};

export type LogSink = (entry: StructuredLogEntry) => void;

const logContextStorage = new AsyncLocalStorage<LogContext>();
const logSinks: LogSink[] = [];

export function getLogContext(): LogContext {
  return logContextStorage.getStore() ?? {};
}

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  const parent = logContextStorage.getStore() ?? {};
  return logContextStorage.run({ ...parent, ...context }, fn);
}

export function runWithVoiceCallContext<T>(
  context: { sessionId: string; callSid?: string },
  fn: () => T
): T {
  return runWithLogContext(
    {
      channel: 'voice',
      sessionId: context.sessionId,
      ...(context.callSid ? { callSid: context.callSid } : {}),
    },
    fn
  );
}

export function voiceCallLogFields(
  sessionId: string,
  callSid?: string
): LogContext {
  return {
    channel: 'voice',
    sessionId,
    ...(callSid ? { callSid } : {}),
  };
}

export function getRecentLogs(): string[] {
  return [...logBuffer].reverse();
}

function addToBuffer(logLine: string) {
  logBuffer.push(logLine);
  if (logBuffer.length > LOG_BUFFER_SIZE) {
    logBuffer.shift();
  }
}

function emitToSinks(entry: StructuredLogEntry) {
  for (const sink of logSinks) {
    try {
      sink(entry);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[${new Date().toISOString()}] [ERROR] [logger] Log sink failed ${JSON.stringify({
          error: message,
        })}`
      );
    }
  }
}

export function registerLogSink(sink: LogSink): () => void {
  logSinks.push(sink);
  return () => {
    const index = logSinks.indexOf(sink);
    if (index >= 0) {
      logSinks.splice(index, 1);
    }
  };
}

export class Logger {
  private context: string;
  private boundContext: LogContext;

  constructor(context: string, boundContext: LogContext = {}) {
    this.context = context;
    this.boundContext = boundContext;
  }

  child(context: LogContext): Logger {
    return new Logger(this.context, { ...this.boundContext, ...context });
  }

  private mergeLogData(data?: Record<string, unknown>): Record<string, unknown> | undefined {
    const merged = {
      ...getLogContext(),
      ...this.boundContext,
      ...(data ?? {}),
    };
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  private createEntry(
    level: StructuredLogEntry['level'],
    message: string,
    data?: Record<string, unknown>
  ): StructuredLogEntry {
    const timestamp = new Date().toISOString();
    const mergedData = this.mergeLogData(data);
    const logData = mergedData ? ` ${JSON.stringify(mergedData)}` : '';
    return {
      timestamp,
      level,
      context: this.context,
      message,
      data: mergedData,
      raw: `[${timestamp}] [${level}] [${this.context}] ${message}${logData}`,
    };
  }

  private writeEntry(entry: StructuredLogEntry, writer: (line: string) => void): void {
    writer(entry.raw);
    appendLogLine(entry.raw);
    addToBuffer(entry.raw);
    emitToSinks(entry);
  }

  info(message: string, data?: Record<string, unknown>): void {
    this.writeEntry(this.createEntry('INFO', message, data), console.log);
  }

  error(message: string, error?: Error | unknown, data?: Record<string, unknown>): void {
    const errorData = error instanceof Error 
      ? { ...data, error: error.message, stack: error.stack }
      : { ...data, error };
    this.writeEntry(this.createEntry('ERROR', message, errorData), console.error);
  }

  warn(message: string, data?: Record<string, unknown>): void {
    this.writeEntry(this.createEntry('WARN', message, data), console.warn);
  }

  debug(message: string, data?: Record<string, unknown>): void {
    // Always buffer debug logs for critical components even in production
    // so /debug/logs can show them
    const entry = this.createEntry('DEBUG', message, data);
    appendLogLine(entry.raw);
    addToBuffer(entry.raw);
    emitToSinks(entry);
    
    if (process.env.NODE_ENV !== 'production') {
      console.debug(entry.raw);
    }
  }
}

export function createLogger(context: string): Logger {
  return new Logger(context);
}
