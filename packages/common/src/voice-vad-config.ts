/**
 * Shared voice turn-detection tuning for realtime phone and web sessions.
 * Higher VAD thresholds resist ambient noise; a short barge-in hold filters
 * brief non-speech sounds while still allowing natural patient interruption.
 */

export const DEFAULT_VOICE_VAD_THRESHOLD = 0.55;

// Sustained speech (ms) required while Heather is talking before we treat it as
// a real interruption and cancel her audio. This is a DEBOUNCE on barging in,
// NOT the VAD speech-onset (see getVoiceLocalVadSpeechOnsetMs — keep them
// separate). 350ms was too eager: a patient's natural answering rhythm — a
// backchannel ("mm-hm", "yeah"), a breath, or simply starting to answer while
// Heather is finishing one question and beginning the next — cleared 350ms and
// cancelled her TTS, so follow-up questions were generated (and logged in the
// transcript) but never played. 700ms requires a clear, sustained interruption
// while still letting a deliberate "wait—" cut her off. Tune via
// VOICE_BARGE_IN_MIN_SPEECH_MS.
export const DEFAULT_VOICE_BARGE_IN_MIN_SPEECH_MS = 700;

// Endpointing silence before a caller turn is considered finished. Lower =
// Heather recognizes a short answer (e.g. "no, nothing new") as turn-end faster
// and replies sooner, trimming the dead air after the symptom gate. 300ms keeps
// enough of a pause to avoid clipping mid-sentence hesitations.
export const DEFAULT_VOICE_SILENCE_DURATION_MS = 300;

export function getVoiceVadThreshold(): number {
  const configured = process.env.VOICE_VAD_THRESHOLD?.trim();
  const parsed = parseFloat(configured || String(DEFAULT_VOICE_VAD_THRESHOLD));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_VOICE_VAD_THRESHOLD;
}

export function getVoiceBargeInMinSpeechMs(): number {
  const configured = parseInt(
    process.env.VOICE_BARGE_IN_MIN_SPEECH_MS || String(DEFAULT_VOICE_BARGE_IN_MIN_SPEECH_MS),
    10
  );
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_VOICE_BARGE_IN_MIN_SPEECH_MS;
}

/**
 * How long the patient may pause mid-answer before their turn is treated as
 * over (CTP #3 Block 2.5, 2026-08-25).
 *
 * Nadine, Aug 21: "I think Heather sometimes fills in the space." Older
 * patients pause mid-sentence — to breathe, to find a word, to read a bottle
 * label — and DEFAULT_VOICE_SILENCE_DURATION_MS (300ms) is far below that.
 * Talking over a heart-failure patient who is catching their breath is both
 * rude and clinically counterproductive: the pause itself is information.
 *
 * Separate knob from VOICE_SILENCE_TIMEOUT_MS on purpose. That one also
 * governs how fast the system reacts to silence in other states; widening it
 * globally would slow every turn. This applies to PATIENT turns only.
 *
 * Barge-in is unaffected — the patient can still cut Heather off at any time
 * (getVoiceBargeInMinSpeechMs); this only stops HER starting during THEIR
 * pause. Default 1100ms, mid-range of the 900-1400ms the plan asks be tested.
 */
export const DEFAULT_VOICE_TURN_SILENCE_MS = 1100;

export function getVoiceTurnSilenceMs(): number {
  const configured = parseInt(
    process.env.VOICE_TURN_SILENCE_MS || String(DEFAULT_VOICE_TURN_SILENCE_MS),
    10
  );
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_VOICE_TURN_SILENCE_MS;
}

export function getVoiceSilenceDurationMs(): number {
  const configured = parseInt(
    process.env.VOICE_SILENCE_TIMEOUT_MS || String(DEFAULT_VOICE_SILENCE_DURATION_MS),
    10
  );
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_VOICE_SILENCE_DURATION_MS;
}

/**
 * Sustained speech (ms) the local VAD requires before confirming a caller turn
 * has STARTED (onset). This is distinct from {@link getVoiceBargeInMinSpeechMs}:
 * barge-in min-speech is a debounce on interrupting the assistant and can be
 * large, whereas onset must be SMALL — a few hundred ms at most — or the VAD
 * never fires `speech_started` and the call goes silent after the greeting.
 * They were conflated initially (onset reused the barge-in knob), which let a
 * large VOICE_BARGE_IN_MIN_SPEECH_MS silently break speech detection.
 *
 * 150ms ≈ 7-8 Twilio frames: long enough to reject clicks/coughs, short enough
 * to catch the first syllable of real speech.
 */
export const DEFAULT_VOICE_LOCAL_VAD_SPEECH_ONSET_MS = 150;

export function getVoiceLocalVadSpeechOnsetMs(): number {
  const configured = parseInt(
    process.env.VOICE_LOCAL_VAD_SPEECH_ONSET_MS ||
      String(DEFAULT_VOICE_LOCAL_VAD_SPEECH_ONSET_MS),
    10
  );
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_VOICE_LOCAL_VAD_SPEECH_ONSET_MS;
}

/** Pre-playback cancel uses a shorter hold than audible barge-in. */
export const PRE_PLAYBACK_BARGE_IN_MIN_SPEECH_MS = 200;

/**
 * Local VAD tuning for the standalone pipeline.
 *
 * On the 'realtime' and hybrid 'tts' paths, OpenAI's server VAD detects speech
 * start/stop. The standalone pipeline has no realtime session, so a local
 * endpointer runs over the inbound µ-law frames. These constants tune that
 * energy-based endpointer. (The Silero engine, when enabled, reuses
 * {@link getVoiceVadThreshold} as its speech probability threshold instead.)
 */

/**
 * Per-frame RMS amplitude (normalized 0–1 over the 16-bit range) above which a
 * µ-law frame counts as speech for the energy endpointer.
 *
 * Calibrated against real Twilio µ-law levels (8 kHz, decoded to PCM16): a frame
 * of comfort noise measures ~0.0017, while speech peaking at PCM ~1000 (a soft
 * talker on a phone mic) measures only ~0.011. An earlier 0.02 default required
 * a PCM peak of ~1000+ and silently treated normal/soft speech as silence — so
 * onset never fired and the call dead-aired. 0.005 sits comfortably between the
 * noise floor (~0.0017) and soft speech (~0.011), catching real speech while
 * still rejecting line hiss.
 */
export const DEFAULT_VOICE_LOCAL_VAD_RMS_THRESHOLD = 0.005;

export type LocalVadEngine = 'energy' | 'silero';

export function getVoiceLocalVadRmsThreshold(): number {
  const configured = process.env.VOICE_LOCAL_VAD_RMS_THRESHOLD?.trim();
  const parsed = parseFloat(configured || String(DEFAULT_VOICE_LOCAL_VAD_RMS_THRESHOLD));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_VOICE_LOCAL_VAD_RMS_THRESHOLD;
}

export function getVoiceLocalVadEngine(): LocalVadEngine {
  const configured = process.env.VOICE_LOCAL_VAD_ENGINE?.trim()?.toLowerCase();
  return configured === 'silero' ? 'silero' : 'energy';
}

/**
 * Identity-verification ("MFA") gate on a call. When ENABLED (default), PHI is
 * withheld until the caller confirms name + DOB via verify_patient_identity
 * (WCM compliance): the call starts unverified and the greeting uses the
 * PHI-free challenge prompt until the flag flips.
 *
 * Set VOICE_IDENTITY_GATE_DISABLED=true to turn the gate OFF — calls then start
 * already-verified, PHI flows immediately, and verify_patient_identity is a
 * no-op. The tool and all gate code remain in place, so re-enabling is just
 * removing the env var. Default stays ON so disabling is an explicit, audited
 * opt-out rather than an accidental compliance regression.
 */
export function isIdentityGateEnabled(): boolean {
  const disabled = process.env.VOICE_IDENTITY_GATE_DISABLED?.trim()?.toLowerCase();
  return !(disabled === 'true' || disabled === '1' || disabled === 'yes');
}

/**
 * The gate for one call, by direction. Follow-up calls Heather places to the
 * patient's own number skip it (Royi, 2026-09-29: the name + date-of-birth
 * step made the follow-up call harder); a caller dialing in is still asked.
 * VOICE_IDENTITY_GATE_OUTBOUND=true puts the gate back on outbound calls.
 * VOICE_IDENTITY_GATE_DISABLED still turns it off everywhere.
 */
export function isIdentityGateEnabledForCall(direction: 'inbound' | 'outbound'): boolean {
  if (!isIdentityGateEnabled()) return false;
  if (direction === 'inbound') return true;
  const outbound = process.env.VOICE_IDENTITY_GATE_OUTBOUND?.trim()?.toLowerCase();
  return outbound === 'true' || outbound === '1' || outbound === 'yes';
}
