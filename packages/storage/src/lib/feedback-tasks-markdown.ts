/**
 * Renderer for the approved-tasks markdown artifacts (clinician input layer).
 *
 * Source of truth stays in Postgres (product_dev_items); these functions turn
 * approved/exported rows into:
 *   - the canonical ordered checklist (docs/PRODUCT_FEEDBACK_TASKS.md)
 *   - one handoff packet per item (docs/feedback-tasks/<rank>-<slug>.md)
 *
 * Shared by GET /api/clinician-feedback/items/export.md and
 * scripts/export-feedback-tasks.ts so the two can never drift.
 */
import type { ProductDevItem } from '../db';

const SECTION_ORDER: Array<{ kinds: string[]; heading: string }> = [
  { kinds: ['safety'], heading: '🛡 Safety' },
  { kinds: ['bug'], heading: '🐛 Bug fixes' },
  { kinds: ['feature'], heading: '✨ Aspirational / features' },
  { kinds: ['prompt_change', 'ux'], heading: 'Prompt & UX changes' },
  { kinds: ['unclear'], heading: 'Unclear — needs grounding' },
];

const bySeverityThenRank = (a: ProductDevItem, b: ProductDevItem): number => {
  const rankA = a.priorityRank ?? Number.MAX_SAFE_INTEGER;
  const rankB = b.priorityRank ?? Number.MAX_SAFE_INTEGER;
  if (rankA !== rankB) return rankA - rankB;
  return (a.createdAt?.getTime?.() ?? 0) - (b.createdAt?.getTime?.() ?? 0);
};

export function shortId(id: string): string {
  return id.replace(/-/g, '').slice(0, 8);
}

export function slugForItem(item: ProductDevItem): string {
  return item.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'item';
}

/** The canonical ordered checklist. Pass approved + exported rows. */
export function renderFeedbackTasksMarkdown(
  items: ProductDevItem[],
  options: { generatedAt: Date }
): string {
  const lines: string[] = [
    '# Product Feedback Tasks',
    '',
    `_Generated ${options.generatedAt.toISOString()} from product_dev_items. Do not edit by hand —`,
    'approve/reject on the Product Feedback board, then run `npm run feedback:export`._',
    '',
  ];

  for (const section of SECTION_ORDER) {
    const sectionItems = items
      .filter((item) => section.kinds.includes(item.kind))
      .sort(bySeverityThenRank);
    if (sectionItems.length === 0) continue;
    lines.push(`## ${section.heading}`, '');
    for (const item of sectionItems) {
      const checked = item.status === 'done' ? 'x' : ' ';
      lines.push(
        `- [${checked}] [${item.severity.toUpperCase()}·${item.kind}] ${item.title} (item:${shortId(item.id)})` +
          (item.affectedWorkflow ? ` — affected: ${item.affectedWorkflow}` : '')
      );
      for (const conflict of item.conflicts ?? []) {
        lines.push(`  - ⚠ conflicts with item:${shortId(conflict.itemId)} — ${conflict.reason}`);
      }
      if (item.duplicateOfItemId) {
        lines.push(`  - ⿻ duplicate of item:${shortId(item.duplicateOfItemId)}`);
      }
    }
    lines.push('');
  }

  if (lines[lines.length - 1] !== '') lines.push('');
  lines.push(`_${items.length} task${items.length === 1 ? '' : 's'} total._`, '');
  return lines.join('\n');
}

/** One handoff packet per approved item — everything Claude Code needs in place. */
export function renderHandoffPacket(item: ProductDevItem): string {
  const plan = item.plan ?? {};
  const lines: string[] = [
    `# [${item.severity.toUpperCase()}·${item.kind}] ${item.title}`,
    '',
    `Item \`${item.id}\` · workflow: ${item.affectedWorkflow ?? 'unspecified'} · status: ${item.status}`,
    '',
    '## Problem (in the clinician\'s words)',
    '',
    item.summary,
    '',
  ];

  if ((item.evidence ?? []).length > 0) {
    lines.push('## Transcript evidence', '');
    for (const evidence of item.evidence) {
      lines.push(`> [${evidence.label}] ${evidence.quote}`, '>');
    }
    lines.push('');
  }

  lines.push('## Plan', '');
  if (plan.approach) lines.push(`**Approach:** ${plan.approach}`, '');
  const listSection = (title: string, entries?: string[]) => {
    if (entries && entries.length > 0) {
      lines.push(`**${title}:**`);
      for (const entry of entries) lines.push(`- ${entry}`);
      lines.push('');
    }
  };
  listSection('Likely files', plan.likelyFiles);
  listSection('Tests to update', plan.testsToUpdate);
  listSection('Risks', plan.risks);
  listSection('Acceptance criteria', plan.acceptanceCriteria);
  listSection('Open questions', plan.openQuestions);

  if ((item.conflicts ?? []).length > 0) {
    lines.push('## Conflicts to respect', '');
    for (const conflict of item.conflicts) {
      lines.push(`- item:${shortId(conflict.itemId)} — ${conflict.reason}`);
    }
    lines.push('');
  }

  if (item.reviewNote) {
    lines.push('## Reviewer note', '', item.reviewNote, '');
  }

  lines.push(
    '## Instructions for Claude Code',
    '',
    '```',
    'Implement this task in-place in the MedComm repo.',
    `- Task: ${item.title}`,
    '- Extend existing modules per docs/REPO_MAP_FOR_FEEDBACK_TRIAGE.md — no parallel abstractions.',
    '- Run `npm run check:ts` after every edit and `npm run check:ts:prepush` before pushing.',
    '- If the fix is behavioral (prompt/escalation/weight/cadence), add a regression case to',
    '  packages/evals/src/datasets/hf_cascade_regressions.json.',
    '- Respect the conflicts listed above; surface open questions instead of guessing.',
    '```',
    ''
  );

  return lines.join('\n');
}
