import { v4 as uuidv4 } from 'uuid';

export class VoiceWeightConfirmationTracker {
  private pendingConfirmationId?: string;
  private pendingWeightLbs?: number;
  private pendingReason?: string;

  validateRetry(
    args: Record<string, unknown>,
    weightLbs?: number | null
  ): {
    claimed: boolean;
    accepted: boolean;
    confirmationId?: string;
  } {
    const claimed = args.confirmedByPatient === true;
    if (!claimed) return { claimed: false, accepted: false };

    const suppliedId = typeof args.confirmationId === 'string' ? args.confirmationId : undefined;
    if (suppliedId && suppliedId === this.pendingConfirmationId) {
      return { claimed: true, accepted: true, confirmationId: suppliedId };
    }

    // Stale or missing confirmationId but the SAME number the patient was asked
    // to confirm: the patient already said "yes" — re-prompting them a second
    // time is the Aug 19 "Can you please repeat your weight one more time" bug.
    // One confirmation round maximum per reading; only a transcript mismatch
    // (Heather may genuinely have misheard WHICH number) keeps the strict path.
    if (
      this.pendingReason !== 'transcript_mismatch' &&
      // A weight the patient never said cannot be "confirmed" by the model
      // re-sending the same invented number — only a genuine re-read, which
      // puts a number in the transcript, clears this.
      this.pendingReason !== 'no_transcript_evidence' &&
      typeof this.pendingWeightLbs === 'number' &&
      typeof weightLbs === 'number' &&
      Number.isFinite(weightLbs) &&
      Math.abs(weightLbs - this.pendingWeightLbs) < 1
    ) {
      return { claimed: true, accepted: true, confirmationId: this.pendingConfirmationId };
    }

    this.pendingConfirmationId ??= uuidv4();
    return {
      claimed: true,
      accepted: false,
      confirmationId: this.pendingConfirmationId,
    };
  }

  /**
   * True when a confirmation is pending and the patient re-stated the same
   * weight. Re-stating the identical number IS the confirmation, so the server
   * latches it even if the model forgot to echo confirmedByPatient/
   * confirmationId — otherwise the "please confirm your weight" ask loops
   * (observed as visible patient frustration: "I just told you three times").
   * Latches `large_change` AND `baseline_jump` (both are "big change, please
   * confirm" prompts); a transcript-mismatched reading still requires a genuine
   * re-read because the NUMBER itself is in doubt.
   */
  shouldAutoConfirm(weightLbs: number | null | undefined): boolean {
    return (
      (this.pendingReason === 'large_change' || this.pendingReason === 'baseline_jump') &&
      typeof this.pendingWeightLbs === 'number' &&
      typeof weightLbs === 'number' &&
      Number.isFinite(weightLbs) &&
      Math.abs(weightLbs - this.pendingWeightLbs) < 1
    );
  }

  issue(weightLbs?: number, reason?: string): string {
    this.pendingConfirmationId = uuidv4();
    this.pendingWeightLbs =
      typeof weightLbs === 'number' && Number.isFinite(weightLbs) ? weightLbs : undefined;
    this.pendingReason = reason;
    return this.pendingConfirmationId;
  }

  clear(): void {
    this.pendingConfirmationId = undefined;
    this.pendingWeightLbs = undefined;
    this.pendingReason = undefined;
  }
}
