/**
 * WS-G echo guard: what `speech_started` recorded for one user item. `audible`
 * is `hasAudibleAssistantOutput(...)` at that moment; `assistantText` is
 * Heather's current or last line then (kept only when audible).
 */
export interface UserSpeechStart {
  audible: boolean;
  assistantText?: string;
}

/** Bounds on the speech-start records (an item that never transcribes leaves one behind). */
const MAX_KEYED_SPEECH_STARTS = 32;
const MAX_UNKEYED_SPEECH_STARTS = 8;
/** Bound on held and withheld transcript records (ids, text for evidence, short reason codes). */
const MAX_VERDICT_RECORDS = 64;

/**
 * Why the ED phone path kept a completed transcript out of the teach-back
 * record: a filter name (`low_information`, `short_during_assistant`,
 * `pre_greeting`), a phantom reason (`short_echo`, `echo_containment`,
 * `assistant_self`, ...) or `echo_kept_for_sign`.
 */
export type TranscriptWithheldReason = string;

function setBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/**
 * Correlates Realtime responses with the user audio item that triggered them.
 * Transcription is asynchronous, so callers only receive transcript text when
 * that exact item's transcription has already completed.
 */
export class RealtimeTranscriptCorrelation {
  private latestCommittedUserItemId?: string;
  private readonly responseToUserItemId = new Map<string, string>();
  private readonly completedTranscriptsByUserItemId = new Map<string, string>();
  private readonly transcriptWaiters = new Map<
    string,
    Array<(transcript: string | undefined) => void>
  >();
  /**
   * WS-G (ED lane only, VOICE_ECHO_TRANSCRIPT_GUARD on). Two views of a held
   * transcript:
   * - evidence: every completed transcript, available at once, exactly as before
   *   this build. Escalation tools read it, so the live-evidence gates never lose
   *   words the patient may have said (`getEvidenceTranscriptForResponse`).
   * - teach-back: only items the phone filters kept as the patient's own words
   *   (`getCompletedTranscriptForResponse`, `waitForCompletedTranscriptForResponse`).
   * An item the filters dropped, or kept only because it carries a sign, is
   * withheld from the teach-back view. Off the ED lane nothing is held and the
   * two views are the same map.
   */
  private readonly evidenceTranscriptsByUserItemId = new Map<string, string>();
  private readonly transcriptsAwaitingVerdict = new Set<string>();
  private readonly withheldTranscriptReasons = new Map<string, TranscriptWithheldReason>();
  /** Commit order of user items, and the latest committed item when each response was created. */
  private userItemCommitCount = 0;
  private readonly userItemCommitOrder = new Map<string, number>();
  private readonly responseCreatedAfterCommit = new Map<string, number>();
  /** WS-G: speech-start records per item; items without an id (standalone STT) in arrival order. */
  private readonly speechStartsByItemId = new Map<string, UserSpeechStart>();
  private readonly unkeyedSpeechStarts: UserSpeechStart[] = [];

  /** WS-G: record whether Heather was audible when this user item started. */
  noteUserSpeechStarted(itemId: string | undefined, start: UserSpeechStart): void {
    const record: UserSpeechStart = start.audible
      ? { audible: true, assistantText: start.assistantText }
      : { audible: false };
    if (!itemId) {
      this.unkeyedSpeechStarts.push(record);
      if (this.unkeyedSpeechStarts.length > MAX_UNKEYED_SPEECH_STARTS) this.unkeyedSpeechStarts.shift();
      return;
    }
    // A second speech_started for the same item keeps the first record: the
    // item began when the first one fired.
    if (this.speechStartsByItemId.has(itemId)) return;
    this.speechStartsByItemId.set(itemId, record);
    if (this.speechStartsByItemId.size > MAX_KEYED_SPEECH_STARTS) {
      const oldest = this.speechStartsByItemId.keys().next().value;
      if (oldest !== undefined) this.speechStartsByItemId.delete(oldest);
    }
  }

  /** WS-G: the speech-start record for a completed item, removed once read. */
  takeUserSpeechStart(itemId: string | undefined): UserSpeechStart | undefined {
    if (!itemId) return this.unkeyedSpeechStarts.shift();
    const record = this.speechStartsByItemId.get(itemId);
    this.speechStartsByItemId.delete(itemId);
    return record;
  }

  noteUserItemCommitted(itemId?: string): void {
    if (!itemId) return;
    this.latestCommittedUserItemId = itemId;
    if (!this.userItemCommitOrder.has(itemId)) {
      this.userItemCommitCount += 1;
      this.userItemCommitOrder.set(itemId, this.userItemCommitCount);
    }
  }

  noteUserTurnResponseCreated(responseId?: string): void {
    if (!responseId || !this.latestCommittedUserItemId) return;
    this.responseToUserItemId.set(responseId, this.latestCommittedUserItemId);
  }

  /** Any response (patient turn, tool follow-up, nudge): which user items it could already hear. */
  noteResponseCreated(responseId?: string): void {
    if (responseId) this.responseCreatedAfterCommit.set(responseId, this.userItemCommitCount);
  }

  /**
   * A user item's transcription completed. Without `awaitVerdict` the text is
   * in both views at once (the old behavior). With it (the ED phone path while
   * the echo guard is on) the text is evidence at once and joins the
   * teach-back view only on `noteTranscriptAccepted`.
   */
  noteTranscriptCompleted(
    itemId?: string,
    transcript?: string,
    options?: { awaitVerdict?: boolean }
  ): void {
    if (!itemId || !transcript?.trim()) return;
    const text = transcript.trim();
    if (options?.awaitVerdict) {
      setBounded(this.evidenceTranscriptsByUserItemId, itemId, text, MAX_VERDICT_RECORDS);
      if (!this.withheldTranscriptReasons.has(itemId)) {
        this.transcriptsAwaitingVerdict.add(itemId);
        if (this.transcriptsAwaitingVerdict.size > MAX_VERDICT_RECORDS) {
          const oldest = this.transcriptsAwaitingVerdict.values().next().value;
          if (oldest !== undefined) this.transcriptsAwaitingVerdict.delete(oldest);
        }
      }
      return;
    }
    this.publishTranscript(itemId, text);
  }

  /** WS-G: the filters kept this item as the patient's own words; it joins the teach-back view. */
  noteTranscriptAccepted(itemId?: string): void {
    if (!itemId || !this.transcriptsAwaitingVerdict.has(itemId)) return;
    this.transcriptsAwaitingVerdict.delete(itemId);
    const text = this.evidenceTranscriptsByUserItemId.get(itemId);
    if (text !== undefined) this.publishTranscript(itemId, text);
  }

  /**
   * WS-G: keep this held item out of the teach-back view (a filter dropped it,
   * or it was kept only because it carries a sign). It stays evidence. Anyone
   * waiting for it in the teach-back view gets undefined at once. No-op for an
   * item that was not held (off the ED lane, or switch off: the old behavior).
   */
  noteTranscriptWithheld(itemId: string | undefined, reason: TranscriptWithheldReason): void {
    if (!itemId || !this.transcriptsAwaitingVerdict.has(itemId)) return;
    this.transcriptsAwaitingVerdict.delete(itemId);
    setBounded(this.withheldTranscriptReasons, itemId, reason, MAX_VERDICT_RECORDS);
    const waiters = this.transcriptWaiters.get(itemId);
    if (waiters) {
      this.transcriptWaiters.delete(itemId);
      for (const resolve of waiters) resolve(undefined);
    }
  }

  /** WS-G: is this item's transcript held, waiting for the phone filters? */
  isTranscriptAwaitingVerdict(itemId?: string): boolean {
    return !!itemId && this.transcriptsAwaitingVerdict.has(itemId);
  }

  /** WS-G: why this item was kept out of the teach-back view, if it was (ids and codes only). */
  getWithheldTranscriptReason(itemId?: string): TranscriptWithheldReason | undefined {
    return itemId ? this.withheldTranscriptReasons.get(itemId) : undefined;
  }

  /**
   * The transcript an escalation tool may rest on: the teach-back view, else
   * the held or withheld text for that item (as before this build, the raw
   * transcript of the item that triggered the response).
   */
  getEvidenceTranscriptForResponse(responseId?: string): string | undefined {
    if (!responseId) return undefined;
    const itemId = this.responseToUserItemId.get(responseId);
    if (!itemId) return undefined;
    return this.completedTranscriptsByUserItemId.get(itemId) ?? this.evidenceTranscriptsByUserItemId.get(itemId);
  }

  private publishTranscript(itemId: string, text: string): void {
    this.completedTranscriptsByUserItemId.set(itemId, text);
    const waiters = this.transcriptWaiters.get(itemId);
    if (waiters) {
      this.transcriptWaiters.delete(itemId);
      for (const resolve of waiters) resolve(text);
    }
  }

  /**
   * The teach-back view: the transcript of the item that triggered this
   * response, when the phone filters kept it as the patient's own words (off
   * the ED lane: every completed transcript, as before).
   */
  getCompletedTranscriptForResponse(responseId?: string): string | undefined {
    if (!responseId) return undefined;
    const itemId = this.responseToUserItemId.get(responseId);
    return itemId ? this.completedTranscriptsByUserItemId.get(itemId) : undefined;
  }

  /**
   * Like getCompletedTranscriptForResponse, but when the response's user item is
   * known and its transcript has not landed yet, waits up to `timeoutMs` for it.
   * Undefined when there is no known item or the wait runs out.
   */
  waitForCompletedTranscriptForResponse(
    responseId: string | undefined,
    timeoutMs: number
  ): Promise<string | undefined> {
    const ready = this.getCompletedTranscriptForResponse(responseId);
    const itemId = responseId ? this.responseToUserItemId.get(responseId) : undefined;
    if (ready !== undefined || !itemId || timeoutMs <= 0 || this.withheldTranscriptReasons.has(itemId)) {
      return Promise.resolve(ready);
    }

    return new Promise((resolve) => {
      const waiter = (transcript: string | undefined) => {
        clearTimeout(timer);
        resolve(transcript);
      };
      const timer = setTimeout(() => {
        const remaining = (this.transcriptWaiters.get(itemId) ?? []).filter((w) => w !== waiter);
        if (remaining.length > 0) this.transcriptWaiters.set(itemId, remaining);
        else this.transcriptWaiters.delete(itemId);
        resolve(undefined);
      }, timeoutMs);
      this.transcriptWaiters.set(itemId, [...(this.transcriptWaiters.get(itemId) ?? []), waiter]);
    });
  }

  /**
   * True when the user item was committed before the response was created, so
   * the model already had that audio when it produced the response. Undefined
   * when either is unknown.
   */
  itemCommittedBeforeResponse(itemId?: string, responseId?: string): boolean | undefined {
    if (!itemId || !responseId) return undefined;
    const itemOrder = this.userItemCommitOrder.get(itemId);
    const heardThrough = this.responseCreatedAfterCommit.get(responseId);
    if (itemOrder === undefined || heardThrough === undefined) return undefined;
    return itemOrder <= heardThrough;
  }
}
