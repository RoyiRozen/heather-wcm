/**
 * "What Heather had in mind" client (FEATURE_CALL_THINKING).
 *
 * Mirrors `apps/api/src/routes/call-thinking.ts` and the view built in
 * `apps/api/src/lib/call-thinking/model.ts`. The endpoint 404s with the flag
 * off, which the transcript viewer reads as "show the plain transcript".
 */
import { apiFetch } from '../api';

export interface ThinkingPrompt {
  index: number;
  sha: string;
  trigger: string;
  label: string;
  at: string;
  text: string;
  lines: number;
}

export type ThinkingItem =
  | {
      kind: 'prompt';
      at: string;
      trigger: string;
      label: string;
      promptIndex: number;
      first: boolean;
      added: string[];
      removed: string[];
      addedCount: number;
      removedCount: number;
    }
  | { kind: 'tool'; at: string; tool: string; label: string; ok: boolean; args: string | null; answer: string | null }
  | { kind: 'nudge'; at: string; trigger: string; label: string; text: string | null }
  | { kind: 'event'; at: string; trigger: string; label: string };

export interface CallThinkingView {
  transcriptId: string;
  recorded: boolean;
  prompts: ThinkingPrompt[];
  /** Keyed by the line's place among the transcript's non-system turns. */
  beforeLine: Record<string, ThinkingItem[]>;
  afterLastLine: ThinkingItem[];
}

export const getCallThinking = (transcriptId: string) =>
  apiFetch<CallThinkingView>(`/api/call-thinking/transcripts/${transcriptId}`);
