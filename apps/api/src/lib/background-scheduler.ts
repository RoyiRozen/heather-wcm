/**
 * The in-process background loops (the every-minute pass in server.ts).
 *
 * Until Nov 2026 they were bare `setInterval`s that nothing ever stopped, so
 * during a deploy the old container kept scheduling beside the new one for the
 * whole drain (up to seven minutes). Loops registered here stop the moment the
 * drain starts, and stand by while another process holds the scheduler lease.
 */
import { createLogger } from '../../../../packages/common/src/logger';
import { isSchedulerLeader } from '../../../../packages/storage/src/lib/scheduler-leader';

const logger = createLogger('background-scheduler');

const handles = new Set<NodeJS.Timeout>();
let stopped = false;

/**
 * Run `tick` every `intervalMs` until the schedulers are stopped. `leaderOnly`
 * (default true) also skips ticks while another process holds the scheduler
 * lease; pass false for a loop every long-lived server should run.
 */
export function scheduleBackground(
  tick: () => void,
  intervalMs: number,
  options?: { leaderOnly?: boolean }
): void {
  const leaderOnly = options?.leaderOnly !== false;
  const handle = setInterval(() => {
    if (stopped) return;
    if (leaderOnly && !isSchedulerLeader()) return;
    tick();
  }, intervalMs);
  handle.unref();
  handles.add(handle);
}

export function backgroundSchedulersStopped(): boolean {
  return stopped;
}

/** Stop every registered loop. Work already in flight finishes; nothing new starts. Safe to call twice. */
export function stopBackgroundSchedulers(): number {
  stopped = true;
  const count = handles.size;
  for (const handle of handles) clearInterval(handle);
  handles.clear();
  if (count > 0) {
    logger.info('Background loops stopped', { callflowEvent: 'scheduler.stopped', loops: count });
  }
  return count;
}

/** Tests only. */
export function resetBackgroundSchedulersForTests(): void {
  for (const handle of handles) clearInterval(handle);
  handles.clear();
  stopped = false;
}
