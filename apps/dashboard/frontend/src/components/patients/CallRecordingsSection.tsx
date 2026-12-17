import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RefreshCcw } from 'lucide-react';
import { fetchRecordingPlayback, getCallRecordings, type CallRecording } from '../../api';
import CallIdChip from '../CallIdChip';
import { RecordingDownloadButton } from '../SecureRecordingAudio';
import { RecordingAudioLifecycle } from './recording-audio-lifecycle';

interface CallRecordingsSectionProps {
  patientId: string;
  showHeader?: boolean;
}

function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return 'n/a';
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes <= 0) return `${remainder}s`;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function formatClock(seconds: number): string {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const remainder = whole % 60;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "Sun, Jul 12" + "3:20 PM" — clinicians navigate recordings by time. */
function formatCallDay(date: Date): string {
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
function formatCallTime(date: Date): string {
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function statusLabel(status: CallRecording['status']): string {
  switch (status) {
    case 'stored':
      return 'Ready';
    case 'pending':
      return 'Processing';
    case 'failed':
      return 'Failed';
    case 'absent':
      return 'No audio';
    default:
      return status;
  }
}

/* Status pills follow the brand status scale (deepened coral / sand / sage on
   pale washes). The happy path ("Ready") is intentionally unbadged — a playable
   waveform already says it; pills only appear when something needs attention. */
function statusStyle(status: CallRecording['status']): React.CSSProperties {
  switch (status) {
    case 'pending':
      return { color: 'var(--cc-amber)', background: 'var(--cc-amber-bg)' };
    case 'failed':
      return { color: 'var(--cc-red)', background: 'var(--cc-red-bg)' };
    default:
      return { color: 'var(--cc-ink-soft)', background: 'var(--cc-paper-2)' };
  }
}

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;
const WAVE_BARS = 44;

/**
 * Deterministic, decorative waveform seeded from the recording id — stable
 * across renders, no audio analysis. Neighbor-smoothed so it reads as a calm
 * "breath" wave (the brand motif), not noise.
 */
function useWaveform(seedText: string): number[] {
  return useMemo(() => {
    let seed = 0;
    for (let i = 0; i < seedText.length; i++) seed = (seed * 31 + seedText.charCodeAt(i)) >>> 0;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    const raw = Array.from({ length: WAVE_BARS }, (_, i) => {
      const swell = 0.55 + 0.45 * Math.sin((i / WAVE_BARS) * Math.PI); // taller mid-call
      return (0.35 + 0.65 * rand()) * swell;
    });
    // Two smoothing passes → gentle rolling wave.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < raw.length - 1; i++) {
        raw[i] = (raw[i - 1] + raw[i] * 2 + raw[i + 1]) / 4;
      }
    }
    return raw.map((v) => Math.max(0.18, Math.min(1, v)));
  }, [seedText]);
}

/**
 * Press-to-play waveform player. Nothing loads until the clinician taps play
 * (`preload="none"`), and playback hard-stops on unmount — a detached <audio>
 * element otherwise keeps playing with no visible controls left to stop it.
 * The waveform doubles as the seek control via an invisible, fully accessible
 * range input stacked on top of the bars.
 */
function RecordingPlayer({
  recording,
  activeId,
  onPlay,
}: {
  recording: CallRecording;
  activeId: string | null;
  onPlay: (id: string) => void;
}) {
  const recordingId = recording.id;
  const fallbackDurationSec = recording.durationSec;
  const sizeBytes = recording.sizeBytes;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState<number | null>(null);
  const [rateIndex, setRateIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const bars = useWaveform(recordingId);
  const lifecycleRef = useRef<RecordingAudioLifecycle | null>(null);
  if (!lifecycleRef.current) {
    lifecycleRef.current = new RecordingAudioLifecycle();
  }

  // Another recording started — yield the speaker.
  useEffect(() => {
    if (activeId !== recordingId) {
      audioRef.current?.pause();
    }
  }, [activeId, recordingId]);

  useEffect(() => {
    if (!src || !audioRef.current) return;
    audioRef.current.playbackRate = PLAYBACK_RATES[rateIndex];
    audioRef.current.play().catch(() => setFailed(true));
  }, [src, rateIndex]);

  useEffect(() => {
    const audio = audioRef.current;
    lifecycleRef.current?.attach(audio);
    return () => {
      lifecycleRef.current?.dispose();
    };
  }, []);

  const toggle = async () => {
    const audio = audioRef.current;
    if (!src) {
      try {
        setLoadingAudio(true);
        const blob = await fetchRecordingPlayback(recordingId);
        const objectUrl = URL.createObjectURL(blob);
        lifecycleRef.current?.replaceObjectUrl(objectUrl);
        setSrc(objectUrl);
        onPlay(recordingId);
      } catch {
        setFailed(true);
      } finally {
        setLoadingAudio(false);
      }
      return;
    }
    if (!audio) return;
    if (audio.paused) {
      onPlay(recordingId);
      audio.playbackRate = PLAYBACK_RATES[rateIndex];
      audio.play().catch(() => setFailed(true));
    } else {
      audio.pause();
    }
  };

  const cycleRate = () => {
    const next = (rateIndex + 1) % PLAYBACK_RATES.length;
    setRateIndex(next);
    if (audioRef.current) audioRef.current.playbackRate = PLAYBACK_RATES[next];
  };

  const totalSec = duration ?? fallbackDurationSec ?? 0;
  const progress = totalSec > 0 ? Math.min(currentTime / totalSec, 1) : 0;
  const fileSize = formatFileSize(sizeBytes);

  if (failed) {
    return (
      <p className="mt-4 text-sm" style={{ color: 'var(--cc-red)' }}>
        Could not play this recording. Try refreshing the list.
      </p>
    );
  }

  return (
    <div className="mt-4 flex items-center gap-3">
      <audio
        ref={audioRef}
        src={src ?? undefined}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrentTime(0);
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration);
        }}
        onError={() => setFailed(true)}
      />

      <button
        type="button"
        onClick={() => void toggle()}
        disabled={loadingAudio}
        aria-label={playing ? 'Pause recording' : 'Play recording'}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white transition-transform hover:scale-105 active:scale-95"
        style={{
          // Solid fills only — white icons on a gradient fail contrast at the pale end.
          background: playing ? 'var(--cc-red)' : 'var(--cc-slate)',
          boxShadow: playing ? '0 0 0 6px var(--cc-red-bg)' : 'var(--cc-shadow-sm)',
          transition: 'box-shadow 300ms ease, transform 150ms ease',
        }}
      >
        {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" className="ml-0.5" />}
      </button>

      {/* Waveform seek — decorative bars underneath, real range input on top. */}
      <div className="relative h-10 min-w-0 flex-1">
        <div className="absolute inset-0 flex items-center gap-[2px]" aria-hidden="true">
          {bars.map((h, i) => {
            const played = (i + 0.5) / bars.length <= progress;
            return (
              <span
                key={i}
                className="min-w-0 flex-1 rounded-full"
                style={{
                  height: `${Math.round(h * 34)}px`,
                  background: played
                    ? 'linear-gradient(180deg, var(--cc-coral), var(--cc-rose))'
                    : 'linear-gradient(180deg, var(--cc-sky), var(--cc-elevated))',
                  opacity: played ? 1 : 0.9,
                  transition: 'background 200ms ease',
                }}
              />
            );
          })}
        </div>
        <input
          type="range"
          min={0}
          max={totalSec || 0}
          step={0.1}
          value={Math.min(currentTime, totalSec || 0)}
          onChange={(e) => {
            const audio = audioRef.current;
            if (!audio) return;
            const next = Number(e.target.value);
            audio.currentTime = next;
            setCurrentTime(next);
          }}
          aria-label="Seek recording"
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </div>

      <div className="flex shrink-0 flex-col items-end gap-1">
        <span className="cc-mono text-xs tabular-nums" style={{ color: 'var(--cc-ink-soft)' }}>
          {formatClock(currentTime)} / {totalSec > 0 ? formatClock(totalSec) : '–:––'}
        </span>
        <button
          type="button"
          onClick={cycleRate}
          aria-label={`Playback speed ${PLAYBACK_RATES[rateIndex]}x, click to change`}
          title={fileSize ? `Audio file · ${fileSize}` : undefined}
          className="min-h-[24px] rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums transition-colors"
          style={{
            color: rateIndex === 0 ? 'var(--cc-ink-soft)' : 'var(--cc-sky-deep)',
            background: rateIndex === 0 ? 'transparent' : 'var(--cc-elevated)',
            border: '1px solid var(--cc-line)',
          }}
        >
          {PLAYBACK_RATES[rateIndex]}×
        </button>
      </div>

      {/* Save the mp3 — same proxy as playback, audited as a download. */}
      <RecordingDownloadButton recording={recording} compact className="shrink-0" />
    </div>
  );
}

export default function CallRecordingsSection({
  patientId,
  showHeader = true,
}: CallRecordingsSectionProps) {
  const [recordings, setRecordings] = useState<CallRecording[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Only one recording plays at a time; players pause when another takes over.
  const [activeId, setActiveId] = useState<string | null>(null);
  const RECORDINGS_PREVIEW = 2;

  const loadRecordings = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      setShowAll(false); // Reset to collapsed view whenever we reload/switch patients
      setActiveId(null);
      const response = await getCallRecordings(patientId);
      setRecordings(response.recordings || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load call recordings');
      setRecordings([]);
    } finally {
      setLoading(false);
    }
  }, [patientId]);

  useEffect(() => {
    void loadRecordings();
  }, [loadRecordings]);

  const totalSec = recordings.reduce((sum, r) => sum + (r.durationSec ?? 0), 0);

  if (loading) {
    // Skeleton: a resting flat-line wave, shimmering — on-brand quiet state.
    return (
      <div className="cc-card flex items-center gap-3 p-6" aria-busy="true">
        <div className="h-11 w-11 shrink-0 animate-pulse rounded-full" style={{ background: 'var(--cc-elevated)' }} />
        <div className="flex h-10 flex-1 items-center gap-[2px]">
          {Array.from({ length: WAVE_BARS }).map((_, i) => (
            <span
              key={i}
              className="min-w-0 flex-1 animate-pulse rounded-full"
              style={{
                height: `${6 + Math.round(6 * Math.sin(i / 4) ** 2)}px`,
                background: 'var(--cc-elevated)',
                animationDelay: `${(i % 8) * 90}ms`,
              }}
            />
          ))}
        </div>
        <span className="sr-only">Loading call recordings…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="cc-banner cc-banner--error flex-wrap items-center justify-between" role="alert">
        <span className="min-w-0 break-words">{error}</span>
        <button
          type="button"
          onClick={() => void loadRecordings()}
          className="cc-btn cc-btn--sm min-h-[36px]"
        >
          <RefreshCcw size={14} />
          Retry
        </button>
      </div>
    );
  }

  if (recordings.length === 0) {
    return (
      <div
        className="rounded-[var(--cc-radius)] px-6 py-12 text-center"
        style={{ border: '1px dashed var(--cc-line-strong)', background: 'var(--cc-card)' }}
      >
        {/* A resting wave — the section's identity, waiting for its first call. */}
        <div className="mx-auto mb-4 flex h-8 w-40 items-center justify-center gap-[3px]" aria-hidden="true">
          {Array.from({ length: 24 }).map((_, i) => (
            <span
              key={i}
              className="w-[3px] rounded-full"
              style={{
                height: `${4 + Math.round(10 * Math.sin((i / 24) * Math.PI) ** 2)}px`,
                background: 'var(--cc-sky)',
                opacity: 0.7,
              }}
            />
          ))}
        </div>
        <p className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>No call recordings yet.</p>
        <p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
          Recordings from completed voice calls will appear here once processing finishes.
        </p>
      </div>
    );
  }

  // Determine which recordings should be rendered based on the toggle state
  const visibleRecordings = showAll ? recordings : recordings.slice(0, RECORDINGS_PREVIEW);
  const hasMore = recordings.length > RECORDINGS_PREVIEW;

  return (
    <div className="space-y-4">
      {showHeader && (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="cc-display text-lg font-semibold" style={{ color: 'var(--cc-slate)' }}>Call Recordings</h2>
            <p className="mt-1 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
              {recordings.length} call{recordings.length === 1 ? '' : 's'}
              {totalSec > 0 ? ` · ${formatDuration(totalSec)} of audio` : ''} with this patient.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadRecordings()}
            className="cc-btn cc-btn--sm min-h-[36px]"
          >
            <RefreshCcw size={14} />
            Refresh
          </button>
        </div>
      )}

      {/* Chronological rail: newest call at the top, a quiet timeline down the
          left edge — a node per call, coral halo while that call is playing.
          (Rail ≠ status stroke: it is structural, one neutral color, per brand.) */}
      <div className="relative">
        <div
          className="absolute bottom-5 left-[5px] top-5 w-px"
          style={{ background: 'var(--cc-line)' }}
          aria-hidden="true"
        />
        <div className="space-y-4">
          {visibleRecordings.map((recording) => {
            const recordedAt = new Date(recording.createdAt);
            const canPlay = recording.status === 'stored' && !!recording.playbackPath;
            const isActive = activeId === recording.id;

            return (
              <div key={recording.id} className="relative pl-6">
                <span
                  className="absolute left-0 top-7 h-[11px] w-[11px] rounded-full"
                  style={{
                    background: isActive ? 'var(--cc-coral)' : 'var(--cc-sky)',
                    boxShadow: isActive
                      ? '0 0 0 4px var(--cc-red-bg)'
                      : '0 0 0 3px var(--cc-card), 0 0 0 4px var(--cc-line)',
                    transition: 'background 250ms ease, box-shadow 250ms ease',
                  }}
                  aria-hidden="true"
                />

                <div
                  className="cc-card p-5"
                  style={isActive ? { borderColor: 'var(--cc-sky)', boxShadow: 'var(--cc-shadow-md)' } : undefined}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                      <span className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>
                        {formatCallDay(recordedAt)}
                      </span>
                      <span className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                        {formatCallTime(recordedAt)}
                      </span>
                      {recording.durationSec ? (
                        <span
                          className="cc-mono rounded-full px-2 py-0.5 text-xs font-medium tabular-nums"
                          style={{ color: 'var(--cc-sky-deep)', background: 'var(--cc-elevated)' }}
                        >
                          {formatDuration(recording.durationSec)}
                        </span>
                      ) : null}
                      {recording.status !== 'stored' && (
                        <span
                          className="rounded-full px-2.5 py-0.5 text-xs font-semibold"
                          style={statusStyle(recording.status)}
                        >
                          {statusLabel(recording.status)}
                        </span>
                      )}
                    </div>
                    <CallIdChip callSid={recording.callSid} />
                  </div>

                  {canPlay ? (
                    <RecordingPlayer recording={recording} activeId={activeId} onPlay={setActiveId} />
                  ) : (
                    <p className="mt-3 text-sm" style={{ color: 'var(--cc-ink-soft)' }}>
                      {recording.status === 'pending'
                        ? 'Recording is still being processed. Refresh in a moment.'
                        : recording.status === 'absent'
                          ? 'No audio was captured for this call.'
                          : 'Recording is unavailable.'}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Collapse/Expand Toggle Button */}
      {hasMore && (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            onClick={() => setShowAll(!showAll)}
            className="cc-btn min-h-[40px]"
          >
            {showAll ? 'Show less' : `Show all ${recordings.length} calls`}
          </button>
        </div>
      )}
    </div>
  );
}
