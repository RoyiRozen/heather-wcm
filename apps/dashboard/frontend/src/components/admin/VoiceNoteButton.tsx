/**
 * Mic button for Clinical Studio voice notes (CS4).
 *
 * Press → record (clear pulsing state) → press again to stop → upload +
 * transcribe → onResult({audioRef, transcript}). Pressing again later simply
 * records a new note (re-record). Degrades plainly: no MediaRecorder support
 * (old Safari) renders nothing, mic-permission denial shows "type instead" —
 * the text field always remains the fallback.
 */
import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Mic, Square } from 'lucide-react';
import { uploadStudioVoiceNote } from '../../api';
import { pickRecorderMimeType, uploadVoiceNote, type VoiceNoteResult } from '../../lib/voiceNote';

type MicState = 'idle' | 'recording' | 'uploading' | 'denied' | 'error';

export default function VoiceNoteButton({
  onResult,
  disabled,
}: {
  onResult: (result: VoiceNoteResult) => void;
  disabled?: boolean;
}) {
  const [state, setState] = useState<MicState>('idle');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);

  const supported =
    typeof window !== 'undefined' &&
    typeof MediaRecorder !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    pickRecorderMimeType(MediaRecorder.isTypeSupported?.bind(MediaRecorder)) !== null;

  useEffect(
    () => () => {
      recorderRef.current?.stream.getTracks().forEach((track) => track.stop());
    },
    []
  );

  if (!supported) return null; // typing is the fallback

  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickRecorderMimeType(MediaRecorder.isTypeSupported.bind(MediaRecorder))!;
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(chunksRef.current, { type: mimeType });
        if (blob.size === 0) {
          setState('idle');
          return;
        }
        setState('uploading');
        try {
          const result = await uploadVoiceNote(blob, (form) => uploadStudioVoiceNote(form));
          onResult(result);
          setState('idle');
        } catch {
          setState('error');
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setState('recording');
    } catch {
      setState('denied');
    }
  };

  const stop = () => {
    recorderRef.current?.stop();
  };

  if (state === 'denied') {
    return <span className="text-[13px] font-medium text-[#8A5A2E]">Mic blocked. Type instead</span>;
  }

  const recording = state === 'recording';

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => (recording ? stop() : void start())}
        disabled={disabled || state === 'uploading'}
        aria-pressed={recording}
        className="cc-btn cc-btn--sm"
        style={
          recording
            ? { background: 'var(--cc-red-bg)', borderColor: 'var(--cc-red)', color: '#B04431' }
            : undefined
        }
        title={recording ? 'Stop and transcribe' : 'Record a voice note'}
      >
        {recording ? (
          <>
            <Square size={12} className="animate-pulse fill-current" aria-hidden /> Stop
          </>
        ) : state === 'uploading' ? (
          <>
            <LoaderCircle size={14} className="animate-spin" aria-hidden /> Transcribing…
          </>
        ) : (
          <>
            <Mic size={14} aria-hidden /> Speak
          </>
        )}
      </button>
      {state === 'error' && (
        <span className="text-[13px] font-medium text-[#B04431]">Upload failed. Try again or type</span>
      )}
    </span>
  );
}
