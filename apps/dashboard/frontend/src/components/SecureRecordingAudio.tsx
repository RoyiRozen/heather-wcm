import { useEffect, useRef, useState } from 'react';
import { Download, Loader2, Play } from 'lucide-react';
import { downloadCallRecording, fetchRecordingPlayback, type CallRecording } from '../api';

type RecordingRef = Pick<CallRecording, 'id' | 'callSid' | 'createdAt'>;

/**
 * "Download mp3" control shared by every recording surface. Same authenticated
 * proxy as playback (role + org scope enforced server-side); the API audits the
 * access as a download. Filename is PHI-free (see `callRecordingFilename`).
 */
export function RecordingDownloadButton({
  recording,
  compact = false,
  className,
}: {
  recording: RecordingRef;
  /** Icon-only pill (for the tight command-center player row). */
  compact?: boolean;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onDownload = async () => {
    try {
      setBusy(true);
      setError(null);
      await downloadCallRecording(recording);
    } catch (downloadError) {
      setError(downloadError instanceof Error ? downloadError.message : 'Download failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={`inline-flex items-center gap-2 ${className ?? ''}`}>
      <button
        type="button"
        onClick={() => void onDownload()}
        disabled={busy}
        aria-label="Download recording (mp3)"
        title="Download recording (mp3)"
        className={
          compact
            ? 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-60'
            : 'inline-flex min-h-[40px] shrink-0 items-center gap-2 rounded-full px-4 text-sm font-semibold transition-colors hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-60'
        }
        style={{
          color: 'var(--cc-sky-deep, #4E7BA6)',
          background: compact ? 'transparent' : 'var(--cc-card, #fff)',
          border: '1px solid var(--cc-line-strong, #d1d5db)',
        }}
      >
        {busy ? (
          <Loader2 size={compact ? 14 : 15} className="animate-spin" aria-hidden />
        ) : (
          <Download size={compact ? 14 : 15} aria-hidden />
        )}
        {compact ? null : busy ? 'Preparing…' : 'Download mp3'}
      </button>
      {error ? (
        <span className="text-[13px]" role="alert" style={{ color: 'var(--cc-red, #D2553F)' }}>
          {error}
        </span>
      ) : null}
    </span>
  );
}

export default function SecureRecordingAudio({
  recording,
  className,
}: {
  recording: RecordingRef;
  className?: string;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => {
    if (src) URL.revokeObjectURL(src);
  }, [src]);

  const beginPlayback = async () => {
    if (src) {
      await audioRef.current?.play();
      return;
    }
    try {
      setLoading(true);
      setError(null);
      const blob = await fetchRecordingPlayback(recording.id);
      const objectUrl = URL.createObjectURL(blob);
      setSrc(objectUrl);
      window.setTimeout(() => void audioRef.current?.play(), 0);
    } catch (playbackError) {
      setError(playbackError instanceof Error ? playbackError.message : 'Playback failed');
    } finally {
      setLoading(false);
    }
  };

  if (!src) {
    return (
      <div className={`flex flex-wrap items-center gap-3 ${className ?? ''}`}>
        <button
          type="button"
          onClick={() => void beginPlayback()}
          disabled={loading}
          className="inline-flex min-h-[40px] shrink-0 items-center gap-2 rounded-full px-4 text-sm font-semibold text-white transition-colors hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-70"
          style={{ background: 'var(--cc-sky-deep, #4E7BA6)' }}
        >
          {loading ? (
            <Loader2 size={15} className="animate-spin" aria-hidden />
          ) : (
            <Play size={15} aria-hidden />
          )}
          {loading ? 'Loading secure audio…' : 'Play recording'}
        </button>
        <RecordingDownloadButton recording={recording} />
        {error ? (
          <span className="text-[13px]" role="alert" style={{ color: 'var(--cc-red, #D2553F)' }}>
            {error}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div className={`flex flex-wrap items-center gap-3 ${className ?? ''}`}>
      <audio ref={audioRef} controls preload="none" src={src} className="h-10 min-w-0 flex-1" style={{ minWidth: 220 }} />
      <RecordingDownloadButton recording={recording} />
    </div>
  );
}
