import type {
  ChecklistItemDefinition,
  PatientProtocol,
  ProtocolTemplate,
  ProtocolTouchpoint,
  ScheduledProtocolTouchpoint,
} from '../schema';
import { addBusinessDays } from './business-days';
import {
  DEFAULT_CALL_WINDOW,
  addLocalDaysAtHour,
  clampToCallWindow,
  localDayKey,
  localParts,
  type CallWindow,
} from './local-time';

export type ProtocolGraphChannel = 'call' | 'sms';
export type ProtocolGraphTimeOfDay = 'morning' | 'afternoon' | 'evening' | 'immediate' | 'same_day';
export type ProtocolGraphSourceType = 'template' | 'instance';

export interface ProtocolGraphLayout {
  x: number;
  y: number;
}

export interface ProtocolGraphViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface ProtocolGraphNode {
  id: string;
  title: string;
  channel: ProtocolGraphChannel;
  dayOffset: number;
  minuteOffset: number;
  timeOfDay: ProtocolGraphTimeOfDay;
  purpose: string;
  checklistItems: ChecklistItemDefinition[];
  messageTemplate?: string | null;
  promptOverride?: string | null;
  callVariant?: string | null;
  layout: ProtocolGraphLayout;
  sourceType: ProtocolGraphSourceType;
}

export interface ProtocolGraphEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  whenOutcomes: string[] | null;
}

export interface ProtocolGraphDocument {
  nodes: ProtocolGraphNode[];
  edges: ProtocolGraphEdge[];
  viewport: ProtocolGraphViewport;
}

export interface ScheduledTouchpointDefinitionSnapshot extends ProtocolGraphNode {
  templateTouchpointId?: string | null;
  whenOutcomes?: string[] | null;
  dependsOnNodeId?: string | null;
  sameDayDeferred?: { from: string; to: string; reason: 'after_window' } | null;
}

export interface PatientProtocolGraphNodeRuntime {
  scheduledTouchpointId: string;
  status: string;
  scheduledAt: string;
  executedAt?: string | null;
  outcome?: string | null;
  isBlocked: boolean;
  blockedReason?: string | null;
  isEditable: boolean;
}

export interface PatientProtocolGraphResponse {
  protocolId: string;
  patientId: string;
  templateId: string;
  graph: ProtocolGraphDocument;
  runtime: Record<string, PatientProtocolGraphNodeRuntime>;
}

export interface ScheduledAtOptions {
  useBusinessDays?: boolean;
  excludeFederalHolidays?: boolean;
  respectStartDateClock?: boolean;
  /**
   * When set, day offsets and time-of-day defaults are computed against the
   * patient's local wall clock (DST-safe) instead of server-local time, and
   * the result is clamped into the calling window (9am–8pm patient-local by
   * default). Callers opt in behind FEATURE_PROTOCOL_SCHEDULING_V2.
   */
  timeZone?: string;
  callWindow?: CallWindow;
}

const DEFAULT_VIEWPORT: ProtocolGraphViewport = {
  x: 0,
  y: 0,
  zoom: 0.9,
};

const DAY_COLUMN_WIDTH = 320;
const NODE_ROW_HEIGHT = 168;

export function getDefaultViewport(
  viewport?: Partial<ProtocolGraphViewport> | null
): ProtocolGraphViewport {
  return {
    x: Number.isFinite(viewport?.x) ? Number(viewport?.x) : DEFAULT_VIEWPORT.x,
    y: Number.isFinite(viewport?.y) ? Number(viewport?.y) : DEFAULT_VIEWPORT.y,
    zoom: Number.isFinite(viewport?.zoom) ? Number(viewport?.zoom) : DEFAULT_VIEWPORT.zoom,
  };
}

export function formatProtocolNodeTitle(purpose: string): string {
  return purpose
    .replace(/^manual_/, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function getDefaultNodeLayout(dayOffset: number, ordinal: number): ProtocolGraphLayout {
  return {
    x: dayOffset * DAY_COLUMN_WIDTH,
    y: ordinal * NODE_ROW_HEIGHT,
  };
}

export function computeNodeSortOrder(nodes: ProtocolGraphNode[], nodeId: string): number {
  const sorted = [...nodes].sort((left, right) => {
    if (left.dayOffset !== right.dayOffset) return left.dayOffset - right.dayOffset;
    if (left.layout.y !== right.layout.y) return left.layout.y - right.layout.y;
    if (left.minuteOffset !== right.minuteOffset) return left.minuteOffset - right.minuteOffset;
    return left.title.localeCompare(right.title);
  });

  const index = sorted.findIndex((node) => node.id === nodeId);
  return index >= 0 ? index : sorted.length;
}

export function sanitizeChecklistItems(value: unknown): ChecklistItemDefinition[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is ChecklistItemDefinition => {
      return Boolean(
        item &&
          typeof item === 'object' &&
          typeof (item as ChecklistItemDefinition).key === 'string' &&
          typeof (item as ChecklistItemDefinition).label === 'string' &&
          typeof (item as ChecklistItemDefinition).required === 'boolean'
      );
    })
    .map((item) => ({
      key: item.key,
      label: item.label,
      required: item.required,
    }));
}

export function normalizeGraphDocument(input: ProtocolGraphDocument): ProtocolGraphDocument {
  const nodes: ProtocolGraphNode[] = (input.nodes || []).map((node, index) => ({
    id: node.id,
    title: node.title?.trim() || formatProtocolNodeTitle(node.purpose || `node_${index + 1}`),
    channel: (node.channel === 'call' ? 'call' : 'sms') as ProtocolGraphChannel,
    dayOffset: Number.isFinite(node.dayOffset) ? Number(node.dayOffset) : 0,
    minuteOffset: Number.isFinite(node.minuteOffset) ? Number(node.minuteOffset) : 0,
    timeOfDay: isTimeOfDay(node.timeOfDay) ? node.timeOfDay : 'morning',
    purpose: node.purpose?.trim() || `node_${index + 1}`,
    checklistItems: sanitizeChecklistItems(node.checklistItems),
    messageTemplate: node.messageTemplate || null,
    promptOverride: node.promptOverride || null,
    callVariant: node.callVariant || null,
    layout: {
      x: Number.isFinite(node.layout?.x)
        ? Number(node.layout.x)
        : getDefaultNodeLayout(node.dayOffset || 0, index).x,
      y: Number.isFinite(node.layout?.y)
        ? Number(node.layout.y)
        : getDefaultNodeLayout(node.dayOffset || 0, index).y,
    },
    sourceType: (node.sourceType === 'instance'
      ? 'instance'
      : 'template') as ProtocolGraphSourceType,
  }));

  const nodeIdSet = new Set(nodes.map((node) => node.id));
  const edges: ProtocolGraphEdge[] = (input.edges || [])
    .filter((edge) => nodeIdSet.has(edge.sourceNodeId) && nodeIdSet.has(edge.targetNodeId))
    .map((edge) => ({
      id: edge.id || `${edge.sourceNodeId}->${edge.targetNodeId}`,
      sourceNodeId: edge.sourceNodeId,
      targetNodeId: edge.targetNodeId,
      whenOutcomes: Array.isArray(edge.whenOutcomes)
        ? edge.whenOutcomes.filter(
            (outcome): outcome is string => typeof outcome === 'string' && outcome.length > 0
          )
        : null,
    }));

  return {
    nodes,
    edges,
    viewport: getDefaultViewport(input.viewport),
  };
}

export function validateGraphDocument(input: ProtocolGraphDocument): void {
  const graph = normalizeGraphDocument(input);

  if (graph.nodes.length === 0) {
    throw new Error('Protocol graph must contain at least one node');
  }

  const duplicateNodeId = findDuplicate(graph.nodes.map((node) => node.id));
  if (duplicateNodeId) {
    throw new Error(`Duplicate node id detected: ${duplicateNodeId}`);
  }

  const incomingByTarget = new Map<string, number>();
  for (const edge of graph.edges) {
    if (edge.sourceNodeId === edge.targetNodeId) {
      throw new Error(`Node ${edge.sourceNodeId} cannot depend on itself`);
    }

    incomingByTarget.set(edge.targetNodeId, (incomingByTarget.get(edge.targetNodeId) || 0) + 1);
    if ((incomingByTarget.get(edge.targetNodeId) || 0) > 1) {
      throw new Error(`Node ${edge.targetNodeId} has more than one incoming edge`);
    }
  }

  const adjacency = new Map<string, string[]>();
  for (const node of graph.nodes) {
    adjacency.set(node.id, []);
  }
  for (const edge of graph.edges) {
    adjacency.get(edge.sourceNodeId)?.push(edge.targetNodeId);
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (nodeId: string) => {
    if (visited.has(nodeId)) return;
    if (visiting.has(nodeId)) {
      throw new Error('Protocol graph must be acyclic');
    }

    visiting.add(nodeId);
    for (const nextNodeId of adjacency.get(nodeId) || []) {
      visit(nextNodeId);
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };

  for (const node of graph.nodes) {
    visit(node.id);
  }
}

export function buildTemplateGraphDocument(
  template: ProtocolTemplate,
  touchpoints: ProtocolTouchpoint[]
): ProtocolGraphDocument {
  const nodes = [...touchpoints]
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((touchpoint, index) => ({
      id: touchpoint.id,
      title: touchpoint.title || formatProtocolNodeTitle(touchpoint.purpose),
      channel: touchpoint.channel,
      dayOffset: touchpoint.dayOffset,
      minuteOffset: touchpoint.minuteOffset || 0,
      timeOfDay: touchpoint.timeOfDay || 'morning',
      purpose: touchpoint.purpose,
      checklistItems: sanitizeChecklistItems(touchpoint.checklistItems),
      messageTemplate: touchpoint.messageTemplate,
      promptOverride: touchpoint.promptOverride,
      callVariant: touchpoint.callVariant,
      layout: {
        x: Number.isFinite(touchpoint.layoutX)
          ? Number(touchpoint.layoutX)
          : getDefaultNodeLayout(touchpoint.dayOffset, index).x,
        y: Number.isFinite(touchpoint.layoutY)
          ? Number(touchpoint.layoutY)
          : getDefaultNodeLayout(touchpoint.dayOffset, index).y,
      },
      sourceType: 'template' as const,
    }));

  const explicitEdges = touchpoints
    .filter((touchpoint) => touchpoint.dependsOnTouchpointId)
    .map((touchpoint) => ({
      id: `${touchpoint.dependsOnTouchpointId}->${touchpoint.id}`,
      sourceNodeId: touchpoint.dependsOnTouchpointId as string,
      targetNodeId: touchpoint.id,
      whenOutcomes: toStringArray(touchpoint.runIfOutcomes),
    }));

  const hasExplicitEdges = Boolean(
    (template.canvasState as { hasExplicitEdges?: boolean } | null)?.hasExplicitEdges
  );
  const edges =
    explicitEdges.length > 0 || hasExplicitEdges
      ? explicitEdges
      : nodes.slice(1).map((node, index) => ({
          id: `${nodes[index].id}->${node.id}`,
          sourceNodeId: nodes[index].id,
          targetNodeId: node.id,
          whenOutcomes: null,
        }));

  const viewport = getDefaultViewport(
    (template.canvasState as Partial<ProtocolGraphViewport> | null) || undefined
  );

  return {
    nodes,
    edges,
    viewport,
  };
}

export function buildScheduledTouchpointSnapshot(
  node: ProtocolGraphNode,
  options?: {
    templateTouchpointId?: string | null;
    dependsOnNodeId?: string | null;
    whenOutcomes?: string[] | null;
  }
): ScheduledTouchpointDefinitionSnapshot {
  return {
    ...node,
    templateTouchpointId: options?.templateTouchpointId ?? null,
    dependsOnNodeId: options?.dependsOnNodeId ?? null,
    whenOutcomes: options?.whenOutcomes ?? null,
  };
}

export function getTouchpointDefinition(
  scheduledTouchpoint: ScheduledProtocolTouchpoint,
  touchpoint?: Partial<ProtocolTouchpoint> | null
): ScheduledTouchpointDefinitionSnapshot {
  const snapshot =
    scheduledTouchpoint.definitionSnapshot as ScheduledTouchpointDefinitionSnapshot | null;
  if (snapshot?.id) {
    return {
      ...snapshot,
      layout: {
        x: Number.isFinite(snapshot.layout?.x) ? Number(snapshot.layout.x) : 0,
        y: Number.isFinite(snapshot.layout?.y) ? Number(snapshot.layout.y) : 0,
      },
      checklistItems: sanitizeChecklistItems(snapshot.checklistItems),
      callVariant: snapshot.callVariant || null,
      whenOutcomes: Array.isArray(snapshot.whenOutcomes) ? snapshot.whenOutcomes : null,
      dependsOnNodeId: snapshot.dependsOnNodeId || null,
      templateTouchpointId: snapshot.templateTouchpointId || null,
    };
  }

  const fallbackTitle =
    touchpoint?.title || formatProtocolNodeTitle(touchpoint?.purpose || 'check_in');
  return {
    id: scheduledTouchpoint.id,
    title: fallbackTitle,
    channel: (touchpoint?.channel as ProtocolGraphChannel | undefined) || 'sms',
    dayOffset: Number.isFinite(touchpoint?.dayOffset) ? Number(touchpoint?.dayOffset) : 0,
    minuteOffset: Number.isFinite(touchpoint?.minuteOffset) ? Number(touchpoint?.minuteOffset) : 0,
    timeOfDay: isTimeOfDay(touchpoint?.timeOfDay) ? touchpoint.timeOfDay : 'morning',
    purpose: touchpoint?.purpose || 'check_in',
    checklistItems: sanitizeChecklistItems(touchpoint?.checklistItems),
    messageTemplate: touchpoint?.messageTemplate || null,
    promptOverride: touchpoint?.promptOverride || null,
    callVariant: touchpoint?.callVariant || null,
    layout: {
      x: Number.isFinite(touchpoint?.layoutX) ? Number(touchpoint?.layoutX) : 0,
      y: Number.isFinite(touchpoint?.layoutY) ? Number(touchpoint?.layoutY) : 0,
    },
    sourceType: 'instance',
    templateTouchpointId: touchpoint?.id || scheduledTouchpoint.touchpointId || null,
    dependsOnNodeId: null,
    whenOutcomes: null,
  };
}

const TIME_OF_DAY_DEFAULT_HOUR: Record<string, number> = {
  morning: 9,
  afternoon: 14,
  evening: 18,
};

export function computeSameDayDeferral(
  startDate: Date,
  minuteOffset: number,
  window: CallWindow
): { from: Date; to: Date; reason: 'after_window' } | null {
  const from = new Date(startDate.getTime() + minuteOffset * 60_000);
  const clamped = clampToCallWindow(from, window);
  if (
    clamped.clamped &&
    localDayKey(clamped.target, window.timeZone) !== localDayKey(from, window.timeZone)
  ) {
    return { from, to: clamped.target, reason: 'after_window' };
  }
  return null;
}

export function computeScheduledAtForNode(
  startDate: Date,
  node: Pick<ProtocolGraphNode, 'dayOffset' | 'minuteOffset' | 'timeOfDay'>,
  options: ScheduledAtOptions = {}
): Date {
  if (node.timeOfDay === 'same_day') {
    const window: CallWindow = options.callWindow ?? {
      ...DEFAULT_CALL_WINDOW,
      timeZone: options.timeZone ?? DEFAULT_CALL_WINDOW.timeZone,
    };
    const target = new Date(startDate.getTime() + (node.minuteOffset ?? 0) * 60_000);
    return clampToCallWindow(target, window).target;
  }

  // Immediate touchpoints (Call 0 — "while the medic is still present") fire at
  // the enrollment instant plus their minute offset, measured in real (UTC)
  // terms. This deliberately bypasses both the timeZone-derived wall-clock math
  // and the 9am–8pm call-window clamp below: an onboarding call must land right
  // after enrollment, never be pushed forward to 9am, and its stored instant
  // must not drift with the server's timezone. dayOffset is ignored here —
  // "immediate" means day 0.
  if (node.timeOfDay === 'immediate') {
    return new Date(startDate.getTime() + (node.minuteOffset ?? 0) * 60_000);
  }

  // Patient-local path (doc 11 PR-2): day offsets on the patient's calendar,
  // time-of-day defaults at their wall clock, result clamped into the calling
  // window. Business-day (TCM) protocols keep the legacy path — their
  // business-day math is server-calendar based and out of scope here.
  if (options.timeZone && !options.useBusinessDays) {
    const timeZone = options.timeZone;
    const window: CallWindow = options.callWindow ?? {
      ...DEFAULT_CALL_WINDOW,
      timeZone,
    };
    const startLocal = localParts(startDate, timeZone);
    const callerSetTime =
      options.respectStartDateClock !== false &&
      (startLocal.hour !== 0 || startLocal.minute !== 0);
    const baseHour = callerSetTime
      ? startLocal.hour
      : (TIME_OF_DAY_DEFAULT_HOUR[node.timeOfDay ?? 'morning'] ?? 9);
    const baseMinute = callerSetTime ? startLocal.minute : 0;
    let target = addLocalDaysAtHour(startDate, node.dayOffset, baseHour, baseMinute, timeZone);
    if (node.minuteOffset) {
      target = new Date(target.getTime() + node.minuteOffset * 60 * 1000);
    }
    return clampToCallWindow(target, window).target;
  }

  const scheduledDate = options.useBusinessDays
    ? addBusinessDays(startDate, node.dayOffset, {
        excludeFederalHolidays: options.excludeFederalHolidays,
      })
    : new Date(startDate);

  if (!options.useBusinessDays) {
    scheduledDate.setDate(scheduledDate.getDate() + node.dayOffset);
  }

  const callerSetTime =
    options.respectStartDateClock !== false &&
    (startDate.getHours() !== 0 || startDate.getMinutes() !== 0);

  if (callerSetTime) {
    scheduledDate.setHours(startDate.getHours(), startDate.getMinutes(), 0, 0);
  } else {
    switch (node.timeOfDay) {
      case 'afternoon':
        scheduledDate.setHours(14, 0, 0, 0);
        break;
      case 'evening':
        scheduledDate.setHours(18, 0, 0, 0);
        break;
      case 'morning':
      default:
        scheduledDate.setHours(9, 0, 0, 0);
        break;
    }
  }

  if (node.minuteOffset) {
    scheduledDate.setMinutes(scheduledDate.getMinutes() + node.minuteOffset);
  }

  return scheduledDate;
}

export const MAX_PATIENT_CALLS_PER_LOCAL_DAY = 2;

export interface DailyCallCapItem {
  scheduledAt: Date;
  channel: ProtocolGraphChannel;
  isBlocked: boolean;
}

/**
 * Enrollment-time ceiling (doc 11 §3c): at most `maxCallsPerDay` unblocked
 * call touchpoints per patient-local day. Overflow calls roll to the next
 * local day's window start (cascading until a day has room). Blocked
 * touchpoints are dependency-gated retries of the same contact and are
 * exempt; SMS heads-ups are counted separately from calls and are not capped.
 * Mutates `scheduledAt` on the passed items and returns the count moved.
 */
export function enforceDailyCallCap<T extends DailyCallCapItem>(
  items: T[],
  timeZone: string,
  window?: CallWindow,
  maxCallsPerDay: number = MAX_PATIENT_CALLS_PER_LOCAL_DAY
): { items: T[]; moved: number } {
  const effectiveWindow: CallWindow = window ?? { ...DEFAULT_CALL_WINDOW, timeZone };
  const callsByDay = new Map<string, number>();
  const ordered = [...items].sort(
    (left, right) => left.scheduledAt.getTime() - right.scheduledAt.getTime()
  );
  let moved = 0;
  for (const item of ordered) {
    if (item.channel !== 'call' || item.isBlocked) continue;
    let dayKey = localDayKey(item.scheduledAt, timeZone);
    let relocated = false;
    while ((callsByDay.get(dayKey) ?? 0) >= maxCallsPerDay) {
      item.scheduledAt = addLocalDaysAtHour(
        item.scheduledAt,
        1,
        effectiveWindow.startHourLocal,
        0,
        timeZone
      );
      dayKey = localDayKey(item.scheduledAt, timeZone);
      relocated = true;
    }
    if (relocated) moved++;
    callsByDay.set(dayKey, (callsByDay.get(dayKey) ?? 0) + 1);
  }
  return { items, moved };
}

export function buildPatientGraphDocument(
  protocol: PatientProtocol,
  touchpoints: Array<{
    scheduledTouchpoint: ScheduledProtocolTouchpoint;
    touchpoint?: Partial<ProtocolTouchpoint> | null;
  }>
): PatientProtocolGraphResponse {
  const now = Date.now();
  const nodes = touchpoints.map(({ scheduledTouchpoint, touchpoint }) => {
    const definition = getTouchpointDefinition(scheduledTouchpoint, touchpoint);
    return {
      ...definition,
      id: scheduledTouchpoint.id,
      sourceType: definition.sourceType || 'instance',
    };
  });

  const edges = touchpoints
    .filter(({ scheduledTouchpoint }) => scheduledTouchpoint.dependencyId)
    .map(({ scheduledTouchpoint, touchpoint }) => {
      const definition = getTouchpointDefinition(scheduledTouchpoint, touchpoint);
      const whenOutcomes =
        Array.isArray(definition.whenOutcomes) && definition.whenOutcomes.length > 0
          ? definition.whenOutcomes
          : null;

      return {
        id: `${scheduledTouchpoint.dependencyId}->${scheduledTouchpoint.id}`,
        sourceNodeId: scheduledTouchpoint.dependencyId as string,
        targetNodeId: scheduledTouchpoint.id,
        whenOutcomes,
      };
    });

  const runtime = Object.fromEntries(
    touchpoints.map(({ scheduledTouchpoint }) => [
      scheduledTouchpoint.id,
      {
        scheduledTouchpointId: scheduledTouchpoint.id,
        status: scheduledTouchpoint.status,
        scheduledAt: scheduledTouchpoint.scheduledAt.toISOString(),
        executedAt: scheduledTouchpoint.executedAt?.toISOString() || null,
        outcome: scheduledTouchpoint.outcome || null,
        isBlocked: scheduledTouchpoint.isBlocked,
        blockedReason: scheduledTouchpoint.blockedReason || null,
        isEditable:
          scheduledTouchpoint.status === 'pending' &&
          !scheduledTouchpoint.executedAt &&
          scheduledTouchpoint.scheduledAt.getTime() > now,
      },
    ])
  );

  return {
    protocolId: protocol.id,
    patientId: protocol.patientId,
    templateId: protocol.templateId,
    graph: {
      nodes,
      edges,
      viewport: getDefaultViewport(),
    },
    runtime,
  };
}

function findDuplicate(values: string[]): string | null {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return null;
}

function isTimeOfDay(value: unknown): value is ProtocolGraphTimeOfDay {
  return (
    value === 'morning' ||
    value === 'afternoon' ||
    value === 'evening' ||
    value === 'immediate' ||
    value === 'same_day'
  );
}

function toStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const entries = value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0
  );
  return entries.length > 0 ? entries : null;
}
