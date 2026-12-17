/**
 * SDOH code bank — THE ONE WRITER of `sdoh_code_captures.status`
 * (FEATURE_SDOH_CODE_CAPTURE).
 *
 *   suggested ──► accepted ──► retracted
 *       └──────► dismissed
 *
 * Acceptance is the human sign-off the ICD-10-CM guidelines require before
 * patient self-reported SDOH is incorporated into the record (rule
 * `icd_sdoh_sources`); it records who reviewed and when, and that name is what
 * the copy-paste documentation carries. Dismiss and retract need a reason.
 * Compare-and-set: two reviewers clicking at once cannot both win.
 */
import {
  sdohCodeRepository,
  type SdohCaptureStatus,
} from '../../storage/src/repositories/sdoh-code-repository';
import type { SdohCodeCapture } from '../../storage/src/schema';

const ALLOWED_EDGES: Record<SdohCaptureStatus, SdohCaptureStatus[]> = {
  suggested: ['accepted', 'dismissed'],
  accepted: ['retracted'],
  dismissed: [],
  retracted: [],
};

export type SdohReviewDecision = 'accept' | 'dismiss' | 'retract';

const DECISION_TARGET: Record<SdohReviewDecision, SdohCaptureStatus> = {
  accept: 'accepted',
  dismiss: 'dismissed',
  retract: 'retracted',
};

export function isAllowedSdohEdge(from: SdohCaptureStatus, to: SdohCaptureStatus): boolean {
  return ALLOWED_EDGES[from]?.includes(to) ?? false;
}

export type SdohReviewResult =
  | { ok: true; row: SdohCodeCapture }
  | { ok: false; error: 'not_found' | 'illegal_transition' | 'reason_required' | 'conflict'; from?: string };

type Repo = Pick<typeof sdohCodeRepository, 'findById' | 'setStatus'>;

export async function transitionSdohCaptureStatus(params: {
  id: string;
  decision: SdohReviewDecision;
  reviewer: { userId: string | null; name: string };
  note?: string | null;
  now?: Date;
  repo?: Repo;
}): Promise<SdohReviewResult> {
  const repo = params.repo ?? sdohCodeRepository;
  const now = params.now ?? new Date();
  const current = await repo.findById(params.id);
  if (!current) return { ok: false, error: 'not_found' };

  const from = current.status as SdohCaptureStatus;
  const to = DECISION_TARGET[params.decision];
  if (!isAllowedSdohEdge(from, to)) return { ok: false, error: 'illegal_transition', from };

  const note = params.note?.trim() || null;
  if ((to === 'dismissed' || to === 'retracted') && !note) return { ok: false, error: 'reason_required' };

  const row = await repo.setStatus(params.id, to, {
    expectedFrom: from,
    at: now,
    patch: {
      reviewedByUserId: params.reviewer.userId,
      reviewedByName: params.reviewer.name.slice(0, 150),
      reviewedAt: now,
      reviewNote: note,
    },
  });
  if (!row) return { ok: false, error: 'conflict', from };
  return { ok: true, row };
}
