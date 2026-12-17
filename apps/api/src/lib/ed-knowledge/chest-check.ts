/**
 * The chest check on at-home ED phone calls (Oct 14, 2026, Royi's decision: a
 * full nurse-style chest workup). The tree decides, not the model, the way the
 * wound check does (packages/triage/src/wound-check-decision.ts).
 *
 * Why it exists: Brock's knowledge bank rates any chest words RED for every
 * condition but low-risk chest pain (the cross-cutting "Chest pain or
 * pressure" row; abdominal "chest pain accompanying abdominal pain"), and a RED
 * returns no questions, so "the pain has spread to my chest" went straight to
 * 9-1-1 with nothing asked. The check keeps every 9-1-1 floor and asks at most
 * a handful of questions, one per turn, before it decides:
 *
 *   - a 9-1-1 sign already in their words, or any non-chest RED → RED, no questions;
 *   - happening now: RED for every condition but low-risk chest pain (Brock),
 *     whose patients are asked what it feels like (pressure now → RED) and
 *     otherwise left to the bank's own chest tiers;
 *   - already stopped: came on with activity, went away with rest within a few
 *     minutes, no danger signs, no spreading → YELLOW (Daniels' YELLOW tier;
 *     same-day alert, not 9-1-1); anything else or "unsure" → RED.
 *
 * Content lives in clinical/ed_chest_check.v1.json (reviewedBy null, honoured
 * by Royi's decision, pending Brock and Nadine). Any problem loading the file
 * turns the check off, which is today's behaviour (the bank's RED). Kill
 * switch: ED_CHEST_CHECK=off.
 *
 * Oct 16, 2026 (symptom check, WS-E): the decision, matching and argument
 * parsing moved into the shared core (packages/triage/src/symptom-check/
 * chest-legacy.ts) unchanged; this file is the adapter with the same exports.
 * It keeps the file path, the cache, the kill switch and the per-call state.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { resolveEdKnowledgeRepoRoot } from './index';
import {
  parseEdChestCheck,
  type ChestCheckConfig,
  type ChestCheckState,
  type ChestQuestionKey,
} from '../../../../../packages/triage/src/symptom-check/chest-legacy';

export {
  decideChestCheck,
  findFloorFeature,
  mentionsChest,
  parseChestCheckArgs,
  parseEdChestCheck,
  scrubChestMentions,
} from '../../../../../packages/triage/src/symptom-check/chest-legacy';
export type {
  ChestAnswer,
  ChestCheckAnswers,
  ChestCheckConfig,
  ChestCheckQuestion,
  ChestCheckState,
  ChestDecision,
  ChestDecisionInput,
  ChestQuestionKey,
} from '../../../../../packages/triage/src/symptom-check/chest-legacy';

const REPO_ROOT = resolveEdKnowledgeRepoRoot(__dirname);
export const ED_CHEST_CHECK_PATH = resolve(REPO_ROOT, 'clinical/ed_chest_check.v1.json');

let cached: ChestCheckConfig | null | undefined;

/** The chest check, or null (file missing or malformed → the check is off: today's behaviour). */
export function loadEdChestCheck(path = ED_CHEST_CHECK_PATH): ChestCheckConfig | null {
  if (path === ED_CHEST_CHECK_PATH && cached !== undefined) return cached;
  let config: ChestCheckConfig | null = null;
  try {
    config = parseEdChestCheck(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    config = null;
  }
  if (path === ED_CHEST_CHECK_PATH) cached = config;
  return config;
}

/** Kill switch: ED_CHEST_CHECK=off (or false / 0) turns the check off everywhere. */
export function edChestCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.ED_CHEST_CHECK ?? '').trim().toLowerCase();
  return !(value === 'off' || value === 'false' || value === '0');
}

// ─── Per-call state ──────────────────────────────────────────────────────────

const STATE_TTL_MS = 15 * 60 * 1000;
const states = new Map<string, ChestCheckState & { updatedAt: number }>();

/** The live call's state, keyed by session (or patient). A fresh state after 15 quiet minutes. */
export function chestCheckStateFor(key: string, now = Date.now()): ChestCheckState {
  const existing = states.get(key);
  if (existing && now - existing.updatedAt < STATE_TTL_MS) {
    existing.updatedAt = now;
    return existing;
  }
  const fresh = { asked: new Set<ChestQuestionKey>(), questionsAsked: 0, updatedAt: now };
  states.set(key, fresh);
  if (states.size > 5000) {
    for (const [k, s] of states) if (now - s.updatedAt >= STATE_TTL_MS) states.delete(k);
  }
  return fresh;
}

/** Test seam. */
export function resetChestCheckStates(): void {
  states.clear();
}
