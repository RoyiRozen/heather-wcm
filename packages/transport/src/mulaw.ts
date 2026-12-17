/**
 * G.711 µ-law (mulaw) codec helpers.
 *
 * Twilio Media Streams deliver inbound telephony audio as 8 kHz mono µ-law,
 * base64-encoded, ~160 bytes (20 ms) per frame. The standalone voice pipeline
 * needs to (a) measure per-frame energy for local VAD and (b) repackage a
 * buffered utterance as linear PCM16 for the transcription API. Both require
 * decoding µ-law to linear PCM16, which the platform has no built-in for.
 *
 * The decode table is the standard ITU-T G.711 µ-law expansion; it is exact and
 * branch-free at runtime (256-entry lookup). Kept dependency-free on purpose.
 */

const MULAW_BIAS = 0x84; // 132
/** Largest magnitude G.711 represents; louder input clips here rather than wrapping. */
const MULAW_CLIP = 32635;
const MULAW_DECODE_TABLE: Int16Array = (() => {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    // µ-law is stored inverted; undo that first.
    const muVal = ~i & 0xff;
    const sign = muVal & 0x80;
    const exponent = (muVal >> 4) & 0x07;
    const mantissa = muVal & 0x0f;
    let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
    sample -= MULAW_BIAS;
    table[i] = sign ? -sample : sample;
  }
  return table;
})();

/** Decode a single µ-law byte to a signed 16-bit linear PCM sample. */
export function decodeMulawSample(muByte: number): number {
  return MULAW_DECODE_TABLE[muByte & 0xff];
}

/** Decode a µ-law byte buffer to linear PCM16 little-endian samples. */
export function decodeMulawToPcm16(mulaw: Buffer): Int16Array {
  const out = new Int16Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i++) {
    out[i] = MULAW_DECODE_TABLE[mulaw[i]];
  }
  return out;
}

/**
 * Root-mean-square amplitude of a µ-law frame, normalized to [0, 1] against the
 * full 16-bit range. Cheap voice-activity signal: speech sits well above the
 * telephony noise floor, silence/comfort-noise stays near zero.
 */
export function mulawFrameRms(mulaw: Buffer): number {
  if (mulaw.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < mulaw.length; i++) {
    const sample = MULAW_DECODE_TABLE[mulaw[i]];
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / mulaw.length);
  return rms / 32768;
}

/**
 * Wrap decoded PCM16 samples in a minimal RIFF/WAVE container so the buffer can
 * be handed directly to a file-based transcription API without touching disk.
 *
 * @param pcm16 linear PCM16 samples (little-endian on write).
 * @param sampleRate sample rate in Hz (8000 for raw telephony, 16000 if upsampled).
 */
export function pcm16ToWav(pcm16: Int16Array, sampleRate: number): Buffer {
  const numChannels = 1;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcm16.length * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM fmt chunk size
  buffer.writeUInt16LE(1, 20); // audio format = PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bytesPerSample * 8, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < pcm16.length; i++) {
    buffer.writeInt16LE(pcm16[i], 44 + i * bytesPerSample);
  }
  return buffer;
}

/**
 * Nearest-neighbour upsample of 8 kHz PCM16 to 16 kHz by sample doubling.
 * Transcription models are trained at 16 kHz; doubling avoids a resampling dep
 * while giving the model the rate it expects. Quality is dominated by the
 * 8 kHz telephony band anyway, so a fancier filter buys little here.
 */
export function upsample8kTo16k(pcm8k: Int16Array): Int16Array {
  const out = new Int16Array(pcm8k.length * 2);
  for (let i = 0; i < pcm8k.length; i++) {
    out[i * 2] = pcm8k[i];
    out[i * 2 + 1] = pcm8k[i];
  }
  return out;
}

/**
 * Encode linear PCM16 to G.711 µ-law — the inverse of the decode table above.
 *
 * Needed by the voice simulator (packages/evals/src/voice-sim), which speaks a
 * scripted patient into /ws/voice exactly the way Twilio does: TTS returns
 * linear PCM, the media stream wants 8 kHz µ-law. Nothing on the production
 * call path encodes µ-law today (we only ever decode what Twilio sends), so
 * this is additive.
 *
 * Standard ITU-T G.711: bias 0x84, clip at 32635, 8-bit sign/exponent/mantissa
 * code, stored inverted. µ-law is lossy by construction (a 14-bit magnitude is
 * folded into 8 bits), so decode(encode(x)) is quantized, not equal to x —
 * the round-trip error is bounded in RELATIVE terms, which is what the tests
 * assert. Kept dependency-free and branch-light, matching the decoder.
 */
export function encodePcm16ToMulaw(samples: Int16Array): Buffer {
  const out = Buffer.alloc(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let sample = samples[i];
    // Sign bit from the ORIGINAL value, then work with the magnitude.
    const sign = (sample >> 8) & 0x80;
    if (sign) sample = -sample;
    if (sample > MULAW_CLIP) sample = MULAW_CLIP;
    sample += MULAW_BIAS;

    // Exponent = position of the highest set bit above the bias floor.
    let exponent = 7;
    for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; exponent--, mask >>= 1) {
      /* scan down to the first set bit */
    }
    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    // µ-law is transmitted inverted.
    out[i] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }
  return out;
}

/**
 * Downsample 24 kHz PCM16 to 8 kHz by averaging each block of 3 samples.
 *
 * OpenAI's speech endpoint returns 24 kHz PCM; Twilio media streams are 8 kHz.
 * A box filter over 3 samples is a crude low-pass, but the source is a clean
 * synthetic TTS voice band-limited well under 4 kHz, so there is little energy
 * above Nyquist to alias down — and the destination is a telephony codec that
 * discards everything above 4 kHz anyway. Averaging (rather than picking every
 * third sample) is what keeps the aliasing acceptable; do not "optimize" this
 * into decimation.
 */
export function downsample24kTo8k(samples: Int16Array): Int16Array {
  const out = new Int16Array(Math.floor(samples.length / 3));
  for (let i = 0; i < out.length; i++) {
    const base = i * 3;
    out[i] = ((samples[base] + samples[base + 1] + samples[base + 2]) / 3) | 0;
  }
  return out;
}

/** Downsample 16 kHz PCM16 to 8 kHz by averaging sample pairs. See {@link downsample24kTo8k}. */
export function downsample16kTo8k(samples: Int16Array): Int16Array {
  const out = new Int16Array(Math.floor(samples.length / 2));
  for (let i = 0; i < out.length; i++) {
    const base = i * 2;
    out[i] = ((samples[base] + samples[base + 1]) / 2) | 0;
  }
  return out;
}
