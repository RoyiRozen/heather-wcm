/**
 * Enrollment scan: every port of EnrollmentScanPorts in memory, for tests and
 * the simulation (PLAN section 3.5). NEVER imported by production code.
 *
 * - store: an in-memory ScanStore with the repository's exact compare-and-set,
 *   unique key, ordering and PHI clearing rules. Rows carry every column default
 *   of migration 0119, so they have the drizzle $inferSelect shapes. Reads and
 *   writes return copies, so callers can never mutate a stored row.
 * - Deterministic uuid-shaped ids from counters: scans
 *   00000000-0000-4000-a000-000000000001 and up, pages ...-b000-... and up.
 * - clock: starts at 2026-10-15T14:00:00.000Z unless opts.now is given.
 * - chat, readPage, parseText, findMatches, findPatient, applyToPatient are
 *   scripted through opts (a function, a queue of answers, or an Error); every
 *   call is recorded in calls.<port> as its argument list.
 * - log records { level, event, fields } and never prints.
 *
 * Only type imports reach apps/api; nothing here touches a database or a model.
 */
import type {
  DischargeAutofillSuggestions,
  DischargePatientMatch,
  DischargeSummaryParsed,
  EnrollmentScanPageRow,
  EnrollmentScanPorts,
  EnrollmentScanRow,
  NewEnrollmentScanPageRow,
  NewEnrollmentScanRow,
  PageRead,
  PageStatus,
  ScanLogFields,
  ScanPatient,
  ScanStatus,
  ScanStore,
} from './types';
import { CLOSED, OPEN_FOR_EXPIRY } from './state-rules';

const DEFAULT_START = '2026-10-15T14:00:00.000Z';

type ChatRequest = Parameters<EnrollmentScanPorts['chat']>[0];
type ChatAnswer = Awaited<ReturnType<EnrollmentScanPorts['chat']>>;
type ImageInput = { buffer: Buffer; contentType: string };
type ParseAnswer = Awaited<ReturnType<EnrollmentScanPorts['parseText']>>;
type ApplyInput = Parameters<EnrollmentScanPorts['applyToPatient']>[0];
type PaperFactsAnswer = Awaited<ReturnType<EnrollmentScanPorts['extractPaperFacts']>>;

/**
 * How a scripted port answers: a function (sync or async), a queue of answers
 * used in order (an Error in the queue is thrown), or a single Error to throw.
 */
export type MemoryScript<A extends unknown[], R> =
  | ((...args: A) => R | Promise<R>)
  | ReadonlyArray<R | Error>
  | Error;

export interface MemoryScanPortsOptions {
  /** Clock start; default 2026-10-15T14:00:00.000Z. */
  now?: Date | string;
  chat?: MemoryScript<[ChatRequest], ChatAnswer>;
  readPage?: MemoryScript<[ImageInput], PageRead>;
  parseText?: MemoryScript<[string, string[]], ParseAnswer>;
  findMatches?: MemoryScript<[DischargeSummaryParsed, string[] | undefined], DischargePatientMatch[]>;
  findPatient?: MemoryScript<[string], ScanPatient | null>;
  applyToPatient?: MemoryScript<[ApplyInput], void>;
  /** PAPER_FACTS reading pass. Not given: every call answers null (no paper facts). */
  extractPaperFacts?: MemoryScript<[string[]], PaperFactsAnswer>;
  buildSuggestions?: (parsed: DischargeSummaryParsed) => DischargeAutofillSuggestions;
  collectUnparseable?: (parsed: DischargeSummaryParsed) => string[];
}

export interface MemoryClock {
  now(): Date;
  advance(ms: number): void;
}

export interface MemoryLogEntry {
  level: 'info' | 'warn' | 'error';
  event: string;
  fields: ScanLogFields | undefined;
}

export interface MemoryScanCalls {
  chat: Array<[ChatRequest]>;
  prepareImage: Array<[ImageInput]>;
  readPage: Array<[ImageInput]>;
  parseText: Array<[string, string[]]>;
  buildSuggestions: Array<[DischargeSummaryParsed]>;
  collectUnparseable: Array<[DischargeSummaryParsed]>;
  findMatches: Array<[DischargeSummaryParsed, string[] | undefined]>;
  findPatient: Array<[string]>;
  applyToPatient: Array<[ApplyInput]>;
  extractPaperFacts: Array<[string[]]>;
  log: MemoryLogEntry[];
}

/** The ScanStore plus two inspection reads for tests (copies of every row). */
export interface MemoryScanStore extends ScanStore {
  allScans(): EnrollmentScanRow[];
  allPages(): EnrollmentScanPageRow[];
}

export interface MemoryScanPorts {
  ports: EnrollmentScanPorts;
  store: MemoryScanStore;
  clock: MemoryClock;
  calls: MemoryScanCalls;
}

/** The error shape prepareImage throws (mirrors ImagePrepError's `code`). */
export interface MemoryImagePrepError extends Error {
  code: 'corrupt' | 'heic_unsupported';
}

function memoryId(kind: 'a' | 'b', n: number): string {
  return `00000000-0000-4000-${kind}000-${String(n).padStart(12, '0')}`;
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function ms(d: Date): number {
  return d.getTime();
}

function statusList<S extends string>(status: S | readonly S[]): readonly string[] {
  return typeof status === 'string' ? [status] : (status as readonly string[]);
}

/** Applies a drizzle-style patch: undefined values are skipped, like drizzle's set(). */
function applyPatch<T extends object>(row: T, patch: object, skip: readonly string[]): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || skip.includes(key)) continue;
    (row as Record<string, unknown>)[key] = copy(value);
  }
}

function byPageOrder(a: EnrollmentScanPageRow, b: EnrollmentScanPageRow): number {
  if (a.position !== b.position) return a.position - b.position;
  const t = ms(a.createdAt) - ms(b.createdAt);
  if (t !== 0) return t;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function byDateThenId<T extends { id: string }>(pick: (row: T) => Date | null): (a: T, b: T) => number {
  return (a, b) => {
    const t = ms(pick(a) ?? new Date(0)) - ms(pick(b) ?? new Date(0));
    if (t !== 0) return t;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

function prepError(code: MemoryImagePrepError['code']): MemoryImagePrepError {
  return Object.assign(new Error(`memory prepareImage: ${code}`), { code });
}

function isCorruptJpeg(buf: Buffer): boolean {
  return (
    buf.length >= 10 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff &&
    buf.subarray(3, 10).toString('latin1') === 'CORRUPT'
  );
}

function isHeic(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString('latin1') === 'ftyp' &&
    buf.subarray(8, 12).toString('latin1') === 'heic'
  );
}

function scripted<A extends unknown[], R>(
  port: string,
  script: MemoryScript<A, R> | undefined,
  record: A[]
): (...args: A) => Promise<R> {
  const queue: Array<R | Error> | null = Array.isArray(script) ? [...(script as ReadonlyArray<R | Error>)] : null;
  return async (...args: A): Promise<R> => {
    record.push(args);
    if (script === undefined) throw new Error(`no script for ${port}`);
    if (script instanceof Error) throw script;
    if (queue) {
      if (queue.length === 0) throw new Error(`no script for ${port}: the queue is empty`);
      const next = queue.shift() as R | Error;
      if (next instanceof Error) throw next;
      return next;
    }
    return (script as (...a: A) => R | Promise<R>)(...args);
  };
}

function createClock(start: Date | string | undefined): MemoryClock {
  let current = ms(new Date(start ?? DEFAULT_START));
  if (Number.isNaN(current)) throw new Error('memory clock: invalid start time');
  return {
    now: () => new Date(current),
    advance: (delta: number) => {
      current += delta;
    },
  };
}

function createStore(clock: MemoryClock): MemoryScanStore {
  const scans = new Map<string, EnrollmentScanRow>();
  const pages = new Map<string, EnrollmentScanPageRow>();
  let scanCounter = 0;
  let pageCounter = 0;

  const pagesOf = (scanId: string): EnrollmentScanPageRow[] =>
    [...pages.values()].filter((p) => p.scanId === scanId);

  const store: MemoryScanStore = {
    async insertScan(row: NewEnrollmentScanRow): Promise<EnrollmentScanRow> {
      const now = clock.now();
      const id = row.id ?? memoryId('a', ++scanCounter);
      if (scans.has(id)) throw new Error('memory store: duplicate enrollment_scans id');
      const stored: EnrollmentScanRow = {
        id,
        createdByUserId: row.createdByUserId,
        organizationId: row.organizationId ?? null,
        status: row.status ?? 'open',
        version: row.version ?? 1,
        source: row.source ?? 'camera',
        combinedText: row.combinedText ?? null,
        truncated: row.truncated ?? false,
        parsed: copy(row.parsed ?? null),
        result: copy(row.result ?? null),
        models: copy(row.models ?? {}),
        errorCode: row.errorCode ?? null,
        patientId: row.patientId ?? null,
        extractingStartedAt: row.extractingStartedAt ?? null,
        extractedAt: row.extractedAt ?? null,
        attachingStartedAt: row.attachingStartedAt ?? null,
        attachedAt: row.attachedAt ?? null,
        closedAt: row.closedAt ?? null,
        phiClearedAt: row.phiClearedAt ?? null,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt ?? now,
        updatedAt: row.updatedAt ?? now,
      };
      scans.set(id, copy(stored));
      return copy(stored);
    },

    async updateScanCas(
      id: string,
      expect: { status: ScanStatus | readonly ScanStatus[]; version?: number },
      patch: Partial<NewEnrollmentScanRow>
    ): Promise<EnrollmentScanRow | null> {
      const row = scans.get(id);
      if (!row) return null;
      if (!statusList(expect.status).includes(row.status)) return null;
      if (expect.version !== undefined && row.version !== expect.version) return null;
      const next = copy(row);
      applyPatch(next, patch, ['id', 'version', 'updatedAt']);
      next.version = row.version + 1;
      next.updatedAt = patch.updatedAt ? new Date(patch.updatedAt) : clock.now();
      scans.set(id, next);
      return copy(next);
    },

    async clearScanPhi(scanId: string, now: Date): Promise<void> {
      const row = scans.get(scanId);
      if (row) {
        row.combinedText = null;
        row.parsed = null;
        row.result = null;
        row.phiClearedAt = new Date(now);
        row.updatedAt = new Date(now);
      }
      for (const page of pagesOf(scanId)) {
        page.text = null;
        page.updatedAt = new Date(now);
      }
    },

    async insertPage(row: NewEnrollmentScanPageRow): Promise<{ page: EnrollmentScanPageRow; inserted: boolean }> {
      const existing = [...pages.values()].find(
        (p) => p.scanId === row.scanId && p.clientPageId === row.clientPageId
      );
      if (existing) return { page: copy(existing), inserted: false };
      if (!scans.has(row.scanId)) throw new Error('memory store: enrollment_scan_pages.scan_id has no scan');
      const now = clock.now();
      const id = row.id ?? memoryId('b', ++pageCounter);
      if (pages.has(id)) throw new Error('memory store: duplicate enrollment_scan_pages id');
      const stored: EnrollmentScanPageRow = {
        id,
        scanId: row.scanId,
        clientPageId: row.clientPageId,
        position: row.position,
        status: row.status ?? 'reading',
        isPaperwork: row.isPaperwork ?? null,
        legibility: row.legibility ?? null,
        issues: copy(row.issues ?? []),
        text: row.text ?? null,
        errorCode: row.errorCode ?? null,
        contentType: row.contentType ?? null,
        byteSize: row.byteSize ?? null,
        sha256: row.sha256 ?? null,
        readModel: row.readModel ?? null,
        readStartedAt: row.readStartedAt ?? null,
        readAt: row.readAt ?? null,
        createdAt: row.createdAt ?? now,
        updatedAt: row.updatedAt ?? now,
      };
      pages.set(id, copy(stored));
      return { page: copy(stored), inserted: true };
    },

    async updatePageCas(
      id: string,
      expect: { status: PageStatus | readonly PageStatus[] },
      patch: Partial<NewEnrollmentScanPageRow>
    ): Promise<EnrollmentScanPageRow | null> {
      const row = pages.get(id);
      if (!row) return null;
      if (!statusList(expect.status).includes(row.status)) return null;
      const next = copy(row);
      applyPatch(next, patch, ['id', 'updatedAt']);
      next.updatedAt = patch.updatedAt ? new Date(patch.updatedAt) : clock.now();
      pages.set(id, next);
      return copy(next);
    },

    async findScanById(id: string): Promise<EnrollmentScanRow | null> {
      const row = scans.get(id);
      return row ? copy(row) : null;
    },

    async findPageById(id: string): Promise<EnrollmentScanPageRow | null> {
      const row = pages.get(id);
      return row ? copy(row) : null;
    },

    async findPageByClientId(scanId: string, clientPageId: string): Promise<EnrollmentScanPageRow | null> {
      const row = pagesOf(scanId).find((p) => p.clientPageId === clientPageId);
      return row ? copy(row) : null;
    },

    async listPages(scanId: string): Promise<EnrollmentScanPageRow[]> {
      return pagesOf(scanId).sort(byPageOrder).map(copy);
    },

    async countPages(scanId: string): Promise<{ active: number; total: number }> {
      const rows = pagesOf(scanId);
      return { active: rows.filter((p) => p.status !== 'removed').length, total: rows.length };
    },

    async maxPosition(scanId: string): Promise<number> {
      return pagesOf(scanId).reduce((max, p) => Math.max(max, p.position), 0);
    },

    async listExpirable(now: Date, limit: number): Promise<EnrollmentScanRow[]> {
      return [...scans.values()]
        .filter((s) => (OPEN_FOR_EXPIRY as readonly string[]).includes(s.status) && ms(s.expiresAt) <= ms(now))
        .sort(byDateThenId((s) => s.expiresAt))
        .slice(0, limit)
        .map(copy);
    },

    async listStaleExtracting(before: Date, limit: number): Promise<EnrollmentScanRow[]> {
      return [...scans.values()]
        .filter((s) => s.status === 'extracting' && s.extractingStartedAt !== null && ms(s.extractingStartedAt) <= ms(before))
        .sort(byDateThenId((s) => s.extractingStartedAt))
        .slice(0, limit)
        .map(copy);
    },

    async listStaleAttaching(before: Date, limit: number): Promise<EnrollmentScanRow[]> {
      return [...scans.values()]
        .filter((s) => s.status === 'attaching' && s.attachingStartedAt !== null && ms(s.attachingStartedAt) <= ms(before))
        .sort(byDateThenId((s) => s.attachingStartedAt))
        .slice(0, limit)
        .map(copy);
    },

    async listStaleReadingPages(before: Date, limit: number): Promise<EnrollmentScanPageRow[]> {
      return [...pages.values()]
        .filter((p) => p.status === 'reading' && p.readStartedAt !== null && ms(p.readStartedAt) <= ms(before))
        .sort(byDateThenId((p) => p.readStartedAt))
        .slice(0, limit)
        .map(copy);
    },

    async listClosedWithPhi(limit: number): Promise<EnrollmentScanRow[]> {
      return [...scans.values()]
        .filter(
          (s) =>
            (CLOSED as readonly string[]).includes(s.status) &&
            (s.phiClearedAt === null || [...pages.values()].some((pg) => pg.scanId === s.id && pg.text !== null && pg.text !== ''))
        )
        .sort(byDateThenId((s) => s.createdAt))
        .slice(0, limit)
        .map(copy);
    },

    allScans(): EnrollmentScanRow[] {
      return [...scans.values()].map(copy);
    },

    allPages(): EnrollmentScanPageRow[] {
      return [...pages.values()].map(copy);
    },
  };
  return store;
}

const DEFAULT_SUGGESTIONS = (): DischargeAutofillSuggestions =>
  ({ patient: {}, caseContext: {}, hfProfile: {} }) as unknown as DischargeAutofillSuggestions;

export function createMemoryScanPorts(opts: MemoryScanPortsOptions = {}): MemoryScanPorts {
  const clock = createClock(opts.now);
  const store = createStore(clock);
  const calls: MemoryScanCalls = {
    chat: [],
    prepareImage: [],
    readPage: [],
    parseText: [],
    buildSuggestions: [],
    collectUnparseable: [],
    findMatches: [],
    findPatient: [],
    applyToPatient: [],
    extractPaperFacts: [],
    log: [],
  };
  const buildSuggestions = opts.buildSuggestions ?? DEFAULT_SUGGESTIONS;
  const collectUnparseable = opts.collectUnparseable ?? ((): string[] => []);
  const logAt =
    (level: MemoryLogEntry['level']) =>
    (event: string, fields?: ScanLogFields): void => {
      calls.log.push({ level, event, fields: fields === undefined ? undefined : { ...fields } });
    };

  const ports: EnrollmentScanPorts = {
    scanStore: store,
    now: () => clock.now(),
    chat: scripted('chat', opts.chat, calls.chat),
    async prepareImage(input: ImageInput): Promise<ImageInput> {
      calls.prepareImage.push([input]);
      if (isCorruptJpeg(input.buffer)) throw prepError('corrupt');
      if (isHeic(input.buffer)) throw prepError('heic_unsupported');
      return { buffer: input.buffer, contentType: input.contentType };
    },
    readPage: scripted('readPage', opts.readPage, calls.readPage),
    parseText: scripted('parseText', opts.parseText, calls.parseText),
    buildSuggestions(parsed: DischargeSummaryParsed): DischargeAutofillSuggestions {
      calls.buildSuggestions.push([parsed]);
      return buildSuggestions(parsed);
    },
    collectUnparseable(parsed: DischargeSummaryParsed): string[] {
      calls.collectUnparseable.push([parsed]);
      return collectUnparseable(parsed);
    },
    findMatches: scripted('findMatches', opts.findMatches, calls.findMatches),
    findPatient: scripted('findPatient', opts.findPatient, calls.findPatient),
    applyToPatient: scripted('applyToPatient', opts.applyToPatient, calls.applyToPatient),
    extractPaperFacts:
      opts.extractPaperFacts === undefined
        ? async (pageTexts: string[]): Promise<PaperFactsAnswer> => {
            calls.extractPaperFacts.push([pageTexts]);
            return null;
          }
        : scripted('extractPaperFacts', opts.extractPaperFacts, calls.extractPaperFacts),
    log: { info: logAt('info'), warn: logAt('warn'), error: logAt('error') },
  };

  return { ports, store, clock, calls };
}
