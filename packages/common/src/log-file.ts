import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_RELATIVE_LOG_PATH = path.join('tmp', 'runtime-logs', 'app.log');

let fileLoggingInitErrorLogged = false;

export function isFileLoggingEnabled(): boolean {
  return process.env.NODE_ENV !== 'test' && process.env.LOG_FILE_ENABLED !== 'false';
}

export function resolveLogFilePath(): string {
  const configured = process.env.LOG_FILE_PATH?.trim();
  if (configured) {
    return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
  }
  return path.resolve(process.cwd(), DEFAULT_RELATIVE_LOG_PATH);
}

function ensureLogDirectory(filePath: string): boolean {
  if (!isFileLoggingEnabled()) {
    return false;
  }

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    return true;
  } catch (error) {
    if (!fileLoggingInitErrorLogged) {
      fileLoggingInitErrorLogged = true;
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[${new Date().toISOString()}] [ERROR] [logger] Failed to initialize file logging ${JSON.stringify({
          filePath,
          error: message,
        })}`
      );
    }
    return false;
  }
}

export function appendLogLine(logLine: string): void {
  const filePath = resolveLogFilePath();
  if (!ensureLogDirectory(filePath)) {
    return;
  }
  try {
    fs.appendFileSync(filePath, `${logLine}\n`, 'utf8');
  } catch (error) {
    if (!fileLoggingInitErrorLogged) {
      fileLoggingInitErrorLogged = true;
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[${new Date().toISOString()}] [ERROR] [logger] Failed to append log line ${JSON.stringify({
          filePath,
          error: message,
        })}`
      );
    }
  }
}

export function closeLogStream(): void {
  // No-op now that file writes are synchronous.
}

export async function readLogTailLines(options?: {
  filePath?: string;
  maxBytes?: number;
  maxLines?: number;
}): Promise<string[]> {
  const filePath = options?.filePath ?? resolveLogFilePath();
  const maxBytes = options?.maxBytes ?? 2 * 1024 * 1024;
  const maxLines = options?.maxLines ?? 5000;

  try {
    const stats = await fs.promises.stat(filePath);
    const start = Math.max(0, stats.size - maxBytes);
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const length = stats.size - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      const text = buffer.toString('utf8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      return lines.slice(-maxLines);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}
