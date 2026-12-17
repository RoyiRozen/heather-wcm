/**
 * The Day 1 ED text composer (ED pilot program 2026-10-16), re-exported for
 * apps/api callers (WS-C's one reminder line uses `extraLines`). The pure code
 * lives in packages/triage/src/ed-pilot/day1-text.ts so the protocol executor
 * (packages/scheduler) can compose the text at send time.
 */
export {
  composeEdDay1Text,
  ED_DAY1_SMS_PURPOSE,
  isEdDay1TextPurpose,
  type EdDay1TextOptions,
} from '../../../../../packages/triage/src/ed-pilot/day1-text';
