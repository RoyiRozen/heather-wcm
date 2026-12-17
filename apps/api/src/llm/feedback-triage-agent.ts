/**
 * Feedback triage agent — the reasoning pass of the clinician input layer.
 *
 * One background run per clinician_feedback row: assemble the feedback, the
 * step transcript, the curated repo map, and the open backlog; call the
 * reasoning model; validate strictly; insert product_dev_items. A failed
 * validation is a visible `triage_failed` (retryable from the UI), never a
 * silent half-write.
 *
 * Fire-and-forget from the POST handler (`void startFeedbackTriageRun(...)`):
 * a triage failure must never break feedback capture, same never-throw
 * discipline as slack-notify.ts.
 */
import fs from 'fs';
import path from 'path';
import { createLogger } from '../../../../packages/common/src/logger';
import { OpenAIClient } from '../../../../packages/models/src/openai-client';
import {
  clinicianFeedbackRepository,
} from '../../../../packages/storage/src/repositories/clinician-feedback-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import {
  dashboardNotificationRepository,
} from '../../../../packages/storage/src/repositories/dashboard-notification-repository';
import type {
  ClinicianFeedback,
  NewProductDevItem,
  ProductDevItem,
  ProductDevItemConflict,
  ProductDevItemEvidence,
  ProductDevItemPlan,
} from '../../../../packages/storage/src/db';
import { sendFeedbackTriageSlackPing } from '../lib/slack-notify';
import { firstNameFromUserName } from '../lib/review-comment-notify';
import { dashboardEvents } from '../ws/dashboard';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';

const logger = createLogger('feedback-triage');

export const FEEDBACK_TRIAGED_EVENT = 'feedback:triaged';

const TRANSCRIPT_CHAR_BUDGET = 15_000;
const MAX_ITEMS_PER_FEEDBACK = 8;

export const ITEM_KINDS = ['bug', 'safety', 'feature', 'prompt_change', 'ux', 'unclear'] as const;
export const ITEM_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

export interface TriageItemDraft {
  kind: (typeof ITEM_KINDS)[number];
  severity: (typeof ITEM_SEVERITIES)[number];
  title: string;
  summary: string;
  affectedWorkflow: string | null;
  isAspirational: boolean;
  plan: ProductDevItemPlan;
  duplicateOfItemId: string | null;
  conflicts: ProductDevItemConflict[];
  evidence: ProductDevItemEvidence[];
  suggestedPriorityRank: number | null;
}

export interface TriageOutput {
  items: TriageItemDraft[];
  prioritizationRationale: string;
}

export interface OpenBacklogItem {
  id: string;
  title: string;
  kind: string;
  severity: string;
  affectedWorkflow: string | null;
  likelyFiles: string[];
}

// ---------------------------------------------------------------------------
// Repo map
// ---------------------------------------------------------------------------

const REPO_MAP_CANDIDATES = [
  path.resolve(__dirname, '../../../../docs/REPO_MAP_FOR_FEEDBACK_TRIAGE.md'),
  path.join(process.cwd(), 'docs/REPO_MAP_FOR_FEEDBACK_TRIAGE.md'),
];

export function loadRepoMap(): string | null {
  for (const candidate of REPO_MAP_CANDIDATES) {
    try {
      return fs.readFileSync(candidate, 'utf8');
    } catch {
      // try next candidate
    }
  }
  logger.warn('Repo map not found; triage will run without path validation', {
    candidates: REPO_MAP_CANDIDATES,
  });
  return null;
}

/** Backtick-quoted repo paths in the map — the only paths the model may cite. */
export function extractRepoMapPaths(repoMap: string): string[] {
  const matches = repoMap.match(/`([^`\n]+)`/g) ?? [];
  return matches
    .map((raw) => raw.slice(1, -1).trim())
    .filter((candidate) => /^(apps|packages|docs|scripts)\//.test(candidate));
}

// ---------------------------------------------------------------------------
// Prompt assembly (pure, unit-tested)
// ---------------------------------------------------------------------------

/** OpenAI-format messages jsonb → readable "Speaker: text" lines, tail-truncated. */
export function renderTranscriptForTriage(
  messages: unknown,
  charBudget = TRANSCRIPT_CHAR_BUDGET
): string {
  if (!Array.isArray(messages)) return '(no transcript available)';
  const lines: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const role = String((message as { role?: unknown }).role ?? '');
    if (role === 'system' || role === 'developer') continue;
    const rawContent = (message as { content?: unknown }).content;
    const text =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) =>
                typeof part === 'object' && part && 'text' in part
                  ? String((part as { text?: unknown }).text ?? '')
                  : ''
              )
              .join(' ')
          : '';
    if (!text.trim()) continue;
    const speaker = role === 'assistant' ? 'Heather' : role === 'user' ? 'Patient' : role;
    lines.push(`[${lines.length}] ${speaker}: ${text.trim()}`);
  }
  if (lines.length === 0) return '(no transcript available)';
  let rendered = lines.join('\n');
  if (rendered.length > charBudget) {
    // Keep the END of the call — that's where wrap-up/escalation behavior lives
    // and where clinician reactions usually point.
    rendered = `(…transcript truncated, showing the last ~${Math.round(charBudget / 1000)}k chars)\n` +
      rendered.slice(rendered.length - charBudget);
  }
  return rendered;
}

export interface TriagePromptInputs {
  feedback: Pick<
    ClinicianFeedback,
    'body' | 'referencedMessages' | 'stepContext' | 'inputMode' | 'source'
  >;
  transcriptText: string;
  repoMap: string | null;
  openBacklog: OpenBacklogItem[];
}

export const TRIAGE_SYSTEM_PROMPT = `You are the product triage engineer for MedComm, a post-discharge heart-failure care companion (voice agent "Heather" + SMS + clinician dashboard). A clinician just reviewed a simulated protocol call in the Test Lab and left feedback. Your job is to translate that clinical feedback into classified, prioritized, repo-aware engineering proposals.

Return ONLY a JSON object with this exact shape:
{
  "items": [{
    "kind": "bug" | "safety" | "feature" | "prompt_change" | "ux" | "unclear",
    "severity": "critical" | "high" | "medium" | "low",
    "title": "short imperative title, max 200 chars",
    "summary": "the problem in the clinician's terms — what happened vs what should happen",
    "affectedWorkflow": "e.g. 'voice: teach-back checkpoint', 'escalation zones'",
    "isAspirational": true | false,
    "plan": {
      "approach": "how an engineer should fix/build it",
      "likelyFiles": ["repo paths from the REPO MAP only"],
      "testsToUpdate": ["test files or datasets to touch"],
      "risks": ["what could regress"],
      "acceptanceCriteria": ["verifiable outcomes"],
      "openQuestions": ["what needs a human decision"]
    },
    "duplicateOfItemId": null | "uuid of an OPEN BACKLOG item this duplicates",
    "conflicts": [{ "itemId": "uuid of an OPEN BACKLOG item", "reason": "why they conflict" }],
    "evidence": [{ "quote": "verbatim transcript/feedback quote", "label": "problem" | "good" | "note" }],
    "suggestedPriorityRank": 1
  }],
  "prioritizationRationale": "one paragraph explaining the ordering"
}

Hard rules:
- Safety concerns are NEVER below severity "high".
- Aspirational/feature ideas must be labeled kind "feature" with isAspirational true — never dressed up as bugs.
- One feedback may yield multiple items; split unrelated concerns.
- If you cannot ground a claim in the transcript or the feedback text, use kind "unclear" and say in plan.openQuestions exactly what is missing.
- Conflicts with backlog items are FLAGGED with reasons, never resolved by you.
- plan.likelyFiles may only contain paths that appear in the REPO MAP section (or paths quoted verbatim in the feedback). Do not invent paths.
- duplicateOfItemId and conflicts[].itemId must be ids from the OPEN BACKLOG section, or omitted.
- Keep proposals surgical: extend existing modules per the repo map's "how to change it" notes; never propose parallel abstractions.`;

export function buildTriageUserPrompt(inputs: TriagePromptInputs): string {
  const { feedback, transcriptText, repoMap, openBacklog } = inputs;
  const stepContext = feedback.stepContext
    ? `Day ${feedback.stepContext.protocolDay ?? '?'} · ${feedback.stepContext.label ?? 'unknown checkpoint'} (variant: ${feedback.stepContext.variant ?? 'base'})`
    : '(no checkpoint context)';

  const quotes = (feedback.referencedMessages ?? [])
    .map(
      (ref) =>
        `- [${ref.label}] messages ${ref.startIndex}–${ref.endIndex}: "${ref.quote}"`
    )
    .join('\n');

  const backlog =
    openBacklog.length === 0
      ? '(backlog is empty)'
      : openBacklog
          .map(
            (item) =>
              `- ${item.id} · [${item.kind}·${item.severity}] ${item.title}` +
              (item.affectedWorkflow ? ` (workflow: ${item.affectedWorkflow})` : '') +
              (item.likelyFiles.length ? ` — files: ${item.likelyFiles.join(', ')}` : '')
          )
          .join('\n');

  return [
    `## CLINICIAN FEEDBACK (${feedback.inputMode}, source: ${feedback.source})`,
    `Checkpoint: ${stepContext}`,
    '',
    feedback.body?.trim() || '(no free-form text)',
    '',
    '## QUOTED TRANSCRIPT RANGES (clinician-selected)',
    quotes || '(none selected)',
    '',
    '## FULL STEP TRANSCRIPT',
    transcriptText,
    '',
    '## REPO MAP (the only file paths you may cite)',
    repoMap ?? '(repo map unavailable — leave plan.likelyFiles empty)',
    '',
    '## OPEN BACKLOG (for duplicate & conflict detection)',
    backlog,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Output validation (pure, unit-tested)
// ---------------------------------------------------------------------------

export interface ValidationContext {
  /** Paths allowed in plan.likelyFiles; null disables path filtering. */
  allowedPaths: string[] | null;
  /** Ids of open backlog items — the only valid duplicate/conflict targets. */
  openItemIds: Set<string>;
  /** Verbatim feedback text; paths quoted by the clinician are also allowed. */
  feedbackText?: string;
}

export type ValidationResult =
  | { ok: true; output: TriageOutput }
  | { ok: false; error: string };

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Strict validation of the model's JSON. Structural violations fail the run
 * (visible triage_failed); out-of-map file paths and unknown backlog ids are
 * FILTERED rather than fatal, so one hallucinated path can't discard an
 * otherwise sound proposal.
 */
export function validateTriageOutput(raw: unknown, context: ValidationContext): ValidationResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Output is not a JSON object' };
  const parsed = raw as { items?: unknown; prioritizationRationale?: unknown };
  if (!Array.isArray(parsed.items)) return { ok: false, error: 'Missing items array' };
  // Zero items is a VALID outcome — purely positive feedback ("that call was
  // great") has nothing to propose. Only a malformed shape fails the run.
  if (parsed.items.length > MAX_ITEMS_PER_FEEDBACK) {
    return { ok: false, error: `Model produced ${parsed.items.length} items (max ${MAX_ITEMS_PER_FEEDBACK})` };
  }

  const items: TriageItemDraft[] = [];
  for (let index = 0; index < parsed.items.length; index += 1) {
    const entry = parsed.items[index] as Record<string, unknown>;
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: `Item ${index} is not an object` };
    }
    const kind = entry.kind as TriageItemDraft['kind'];
    if (!ITEM_KINDS.includes(kind)) {
      return { ok: false, error: `Item ${index} has invalid kind "${String(entry.kind)}"` };
    }
    let severity = entry.severity as TriageItemDraft['severity'];
    if (!ITEM_SEVERITIES.includes(severity)) {
      return { ok: false, error: `Item ${index} has invalid severity "${String(entry.severity)}"` };
    }
    // Hard floor, enforced in code as well as in the prompt: safety is never
    // below high.
    if (kind === 'safety' && (severity === 'medium' || severity === 'low')) {
      severity = 'high';
    }
    const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, 200) : '';
    const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
    if (!title || !summary) {
      return { ok: false, error: `Item ${index} is missing title or summary` };
    }

    const planRaw = (entry.plan ?? {}) as Record<string, unknown>;
    const feedbackText = context.feedbackText ?? '';
    const likelyFiles = asStringArray(planRaw.likelyFiles).filter((filePath) => {
      if (context.allowedPaths === null) return true;
      return (
        context.allowedPaths.some(
          (allowed) => filePath === allowed || filePath.startsWith(allowed.replace(/\/$/, '') + '/')
        ) || feedbackText.includes(filePath)
      );
    });

    const conflicts: ProductDevItemConflict[] = Array.isArray(entry.conflicts)
      ? (entry.conflicts as Array<Record<string, unknown>>)
          .filter(
            (conflict) =>
              conflict &&
              typeof conflict.itemId === 'string' &&
              context.openItemIds.has(conflict.itemId) &&
              typeof conflict.reason === 'string'
          )
          .map((conflict) => ({ itemId: conflict.itemId as string, reason: conflict.reason as string }))
      : [];

    const duplicateOfItemId =
      typeof entry.duplicateOfItemId === 'string' && context.openItemIds.has(entry.duplicateOfItemId)
        ? entry.duplicateOfItemId
        : null;

    const evidence: ProductDevItemEvidence[] = Array.isArray(entry.evidence)
      ? (entry.evidence as Array<Record<string, unknown>>)
          .filter((ev) => ev && typeof ev.quote === 'string' && ev.quote.trim())
          .map((ev) => ({
            quote: (ev.quote as string).slice(0, 1000),
            label: ev.label === 'good' || ev.label === 'note' ? (ev.label as 'good' | 'note') : 'problem',
          }))
      : [];

    items.push({
      kind,
      severity,
      title,
      summary,
      affectedWorkflow:
        typeof entry.affectedWorkflow === 'string' && entry.affectedWorkflow.trim()
          ? entry.affectedWorkflow.trim().slice(0, 120)
          : null,
      isAspirational: entry.isAspirational === true,
      plan: {
        approach: typeof planRaw.approach === 'string' ? planRaw.approach : undefined,
        likelyFiles,
        testsToUpdate: asStringArray(planRaw.testsToUpdate),
        risks: asStringArray(planRaw.risks),
        acceptanceCriteria: asStringArray(planRaw.acceptanceCriteria),
        openQuestions: asStringArray(planRaw.openQuestions),
      },
      duplicateOfItemId,
      conflicts,
      evidence,
      suggestedPriorityRank:
        typeof entry.suggestedPriorityRank === 'number' && Number.isFinite(entry.suggestedPriorityRank)
          ? Math.max(1, Math.round(entry.suggestedPriorityRank))
          : null,
    });
  }

  return {
    ok: true,
    output: {
      items,
      prioritizationRationale:
        typeof parsed.prioritizationRationale === 'string' ? parsed.prioritizationRationale : '',
    },
  };
}

// ---------------------------------------------------------------------------
// The background run
// ---------------------------------------------------------------------------

function toOpenBacklogItem(item: ProductDevItem): OpenBacklogItem {
  return {
    id: item.id,
    title: item.title,
    kind: item.kind,
    severity: item.severity,
    affectedWorkflow: item.affectedWorkflow ?? null,
    likelyFiles: item.plan?.likelyFiles ?? [],
  };
}

/**
 * Run one triage pass for a feedback row. Never throws: every failure path
 * marks the run `failed` and the feedback `triage_failed` so the UI can offer
 * a retry.
 */
export async function startFeedbackTriageRun(feedbackId: string): Promise<void> {
  let runId: string | null = null;
  try {
    const feedback = await clinicianFeedbackRepository.findFeedbackById(feedbackId);
    if (!feedback) {
      logger.warn('Triage requested for missing feedback', { feedbackId });
      return;
    }

    const { model, reasoningEffort } = resolveLlmModel('feedback_triage');
    const run = await clinicianFeedbackRepository.createTriageRun({
      feedbackId,
      status: 'running',
      model: model ?? null,
      startedAt: new Date(),
    });
    runId = run.id;
    await clinicianFeedbackRepository.updateFeedbackStatus(feedbackId, 'triaging');

    if (!process.env.OPENAI_API_KEY) {
      throw new Error('OPENAI_API_KEY is not configured');
    }

    // Assemble inputs.
    const transcript = feedback.transcriptId
      ? await transcriptRepository.findById(feedback.transcriptId).catch(() => undefined)
      : undefined;
    const transcriptText = renderTranscriptForTriage(transcript?.messages);
    const repoMap = loadRepoMap();
    const openItems = await clinicianFeedbackRepository.listOpenItems();
    const openBacklog = openItems.map(toOpenBacklogItem);

    const client = new OpenAIClient(process.env.OPENAI_API_KEY, model);
    const response = await client.chat({
      feature: 'feedback_triage',
      messages: [
        { role: 'system', content: TRIAGE_SYSTEM_PROMPT },
        {
          role: 'user',
          content: buildTriageUserPrompt({ feedback, transcriptText, repoMap, openBacklog }),
        },
      ],
      // Reasoning tokens count against max_completion_tokens on gpt-5.x: at
      // effort 'high' over a full transcript the model burned an 8k budget on
      // reasoning alone and returned no content (finishReason 'length').
      // 32k leaves room for both; cost is per token actually used.
      maxTokens: 32_000,
      response_format: { type: 'json_object' },
      // FEEDBACK_TRIAGE_EFFORT still wins; default 'high' (model-roles.ts).
      reasoningEffort,
    });

    if (!response.message.content) {
      throw new Error(`Model returned no content (finishReason: ${response.finishReason})`);
    }

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(response.message.content);
    } catch {
      throw new Error('Model output is not valid JSON');
    }

    const validation = validateTriageOutput(rawParsed, {
      allowedPaths: repoMap ? extractRepoMapPaths(repoMap) : null,
      openItemIds: new Set(openBacklog.map((item) => item.id)),
      feedbackText: feedback.body ?? '',
    });
    if (!validation.ok) {
      await clinicianFeedbackRepository.updateTriageRun(runId, {
        status: 'failed',
        rawOutput: rawParsed as Record<string, unknown>,
        error: `Output validation failed: ${validation.error}`,
        completedAt: new Date(),
        model: response.model ?? client.model,
      });
      await clinicianFeedbackRepository.updateFeedbackStatus(feedbackId, 'triage_failed');
      logger.warn('Triage output failed validation', { feedbackId, runId, error: validation.error });
      return;
    }

    const drafts = validation.output.items;
    const inserted = await clinicianFeedbackRepository.insertItems(
      drafts.map(
        (draft): NewProductDevItem => ({
          triageRunId: runId,
          sourceFeedbackIds: [feedbackId],
          kind: draft.kind,
          severity: draft.severity,
          title: draft.title,
          summary: draft.summary,
          affectedWorkflow: draft.affectedWorkflow,
          plan: draft.plan,
          conflicts: draft.conflicts,
          duplicateOfItemId: draft.duplicateOfItemId,
          evidence: draft.evidence,
          priorityRank: draft.suggestedPriorityRank,
          status: 'proposed',
        })
      )
    );

    await clinicianFeedbackRepository.updateTriageRun(runId, {
      status: 'completed',
      rawOutput: {
        ...(rawParsed as Record<string, unknown>),
        prioritizationRationale: validation.output.prioritizationRationale,
      },
      completedAt: new Date(),
      model: response.model ?? client.model,
    });
    await clinicianFeedbackRepository.updateFeedbackStatus(feedbackId, 'triaged');

    logger.info('Feedback triaged', {
      feedbackId,
      runId,
      itemCount: inserted.length,
      usage: response.usage,
    });

    // No pings for a zero-item outcome (nothing to review on the board) —
    // the feedback row still flips to 'triaged' so the submitter's chip resolves.
    if (inserted.length > 0) {
      await notifyTriageComplete(feedback, inserted);
    }
  } catch (error) {
    logger.error('Feedback triage run failed', error, { feedbackId, runId });
    try {
      if (runId) {
        await clinicianFeedbackRepository.updateTriageRun(runId, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
          completedAt: new Date(),
        });
      }
      await clinicianFeedbackRepository.updateFeedbackStatus(feedbackId, 'triage_failed');
    } catch (markError) {
      logger.error('Failed to mark triage failure', markError, { feedbackId, runId });
    }
  }
}

/** In-app + Slack pings. Copied wiring from prompt-proposals.ts; never throws. */
async function notifyTriageComplete(
  feedback: ClinicianFeedback,
  items: ProductDevItem[]
): Promise<void> {
  const criticalCount = items.filter((item) => item.severity === 'critical').length;
  let submitterFirst = 'A clinician';
  try {
    if (feedback.submittedByUserId) {
      const user = await userRepository.findById(feedback.submittedByUserId);
      submitterFirst = firstNameFromUserName(user?.name ?? user?.email ?? null);
    }
  } catch {
    // keep the fallback name
  }

  const title =
    `${submitterFirst}'s feedback produced ${items.length} proposal${items.length === 1 ? '' : 's'}` +
    (criticalCount > 0 ? ` (${criticalCount} critical)` : '');

  void dashboardNotificationRepository.create({
    type: 'feedback_triaged',
    title,
    link: '/product-feedback',
    recipientRole: 'developer',
    actorName: submitterFirst,
    payload: { feedbackId: feedback.id, itemIds: items.map((item) => item.id) },
  });

  try {
    dashboardEvents.emit(FEEDBACK_TRIAGED_EVENT, {
      feedbackId: feedback.id,
      itemIds: items.map((item) => item.id),
      itemCount: items.length,
      dashboardLink: '/product-feedback',
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    logger.warn('Feedback triage WS emit failed', { error: (error as Error)?.message });
  }

  // D-6: counts + link only — no titles (model titles can embed transcript
  // content), no feedback text, no patient identifiers.
  const kindCounts: Record<string, number> = {};
  for (const item of items) kindCounts[item.kind] = (kindCounts[item.kind] ?? 0) + 1;
  const severityOrder = ['critical', 'high', 'medium', 'low'];
  const topSeverity =
    severityOrder.find((sev) => items.some((item) => item.severity === sev)) ?? 'low';
  const base = (process.env.DASHBOARD_BASE_URL || process.env.BASE_URL || '').replace(/\/$/, '');
  await sendFeedbackTriageSlackPing({
    itemCount: items.length,
    kindCounts,
    topSeverity,
    dashboardLink: `${base}/product-feedback`,
  });
}
