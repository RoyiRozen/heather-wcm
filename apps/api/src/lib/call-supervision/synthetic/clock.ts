/**
 * SYNTHETIC demo support: clocks. The simulation uses the virtual clock (a
 * 90-second deadline runs in no real time and every run is byte-identical);
 * the developer demo route uses the real clock so a person can watch and
 * answer. Never imported by production code paths.
 */
export interface DemoClock {
  now(): Date;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Let time pass (virtual: run due timers in order; real: sleep). */
  advance(ms: number): Promise<void>;
  /** Let pending promise chains settle. */
  settle(): Promise<void>;
  /**
   * Wait until done() holds or maxMs passes. Virtual: only lets promise chains
   * settle (no time passes, so a run stays byte-identical). Real: polls while
   * real time passes (a database round trip takes real milliseconds).
   */
  waitUntil(done: () => boolean, maxMs: number): Promise<void>;
}

const flush = async (rounds = 25): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

interface Timer {
  id: number;
  at: number;
  seq: number;
  fn: () => void;
}

export class VirtualClock implements DemoClock {
  private current: number;
  private seq = 0;
  private nextId = 1;
  private readonly timers = new Map<number, Timer>();

  constructor(start: Date) {
    this.current = start.getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  setTimer(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.current + Math.max(0, ms), seq: this.seq++, fn });
    return id;
  }

  clearTimer(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle);
  }

  async settle(): Promise<void> {
    await flush();
  }

  async waitUntil(done: () => boolean, _maxMs: number): Promise<void> {
    for (let i = 0; i < 40 && !done(); i += 1) await this.settle();
  }

  /** Advance in steps, running every timer that comes due (and any it schedules) in time order. */
  async advance(ms: number): Promise<void> {
    const target = this.current + Math.max(0, ms);
    await flush();
    for (;;) {
      const due = [...this.timers.values()].filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.timers.delete(due.id);
      this.current = Math.max(this.current, due.at);
      due.fn();
      await flush();
    }
    this.current = target;
    await flush();
  }

  pendingTimers(): number {
    return this.timers.size;
  }

  /** Simulate a process crash: every pending timer is lost (nothing runs). */
  dropAllTimers(): void {
    this.timers.clear();
  }
}

export class RealClock implements DemoClock {
  now(): Date {
    return new Date();
  }

  setTimer(fn: () => void, ms: number): unknown {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  clearTimer(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout);
  }

  async advance(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  async settle(): Promise<void> {
    await flush(5);
  }

  async waitUntil(done: () => boolean, maxMs: number): Promise<void> {
    const until = Date.now() + Math.max(0, maxMs);
    while (!done() && Date.now() < until) await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}
