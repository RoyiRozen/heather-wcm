/**
 * Settings and text helpers shared by the per-call note and the day rollup.
 *
 * They live apart from either writer because `last-call-summary` triggers the
 * day rollup and the rollup needs the same flag, model, and trimming — importing
 * one from the other would make the pair circular.
 */

import { resolveLlmModel } from '../../models/src/model-roles';

export const LAST_CALL_SUMMARY_MODEL = resolveLlmModel('last_call_summary').model;

export function isLastCallSummaryEnabled(): boolean {
  // Off by default until validated on a test call (same pattern as other
  // feature-gated voice modules). Set ENABLE_LAST_CALL_SUMMARY=true to turn on.
  return process.env.ENABLE_LAST_CALL_SUMMARY === 'true';
}

/** Trim to `max` characters on a sentence/word boundary, never mid-word. */
export function capText(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const slice = trimmed.slice(0, max);
  const lastStop = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf(' '));
  return (lastStop > 0 ? slice.slice(0, lastStop) : slice).trim();
}
