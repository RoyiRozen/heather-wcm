/**
 * Enrollment scan: the in-page camera (PLAN section 3.16).
 *
 * A full-screen dialog portaled to document.body (outside `.app-content-zoom`).
 * It shows the back camera with a letter-page guide; the shutter captures the
 * whole frame (the guide is only a guide), normalizes it and hands it to
 * `onCapture`. Every track is stopped on close, on Done, on unmount and when
 * the page is hidden. A track that ends on its own (the OS took the camera)
 * restarts once; a second end shows the error panel. Tab stays inside the
 * dialog. Photos are never stored here.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Check, FileText, Flashlight, FlashlightOff, RefreshCw, SwitchCamera, X } from 'lucide-react';
import { cameraErrorKind, offersPhoneCameraApp } from '../../lib/enrollment-scan/camera-errors';
import type { CameraErrorKind } from '../../lib/enrollment-scan/camera-errors';
import { ENROLLMENT_SCAN_COPY as COPY } from '../../lib/enrollment-scan/copy';
import { captureVideoFrame } from '../../lib/enrollment-scan/image-normalize';
import { guideSize } from '../../lib/enrollment-scan/image-size';
import { CHIP_TONE_STYLE } from '../../lib/enrollment-scan/scan-model';
import type { CameraCaptureProps } from '../../lib/enrollment-scan/types';

type Facing = 'environment' | 'user';
type Phase = 'starting' | 'live' | 'error';

/** `torch` is not in TypeScript's DOM types. */
type TorchCapabilities = MediaTrackCapabilities & { torch?: boolean };
type TorchConstraintSet = MediaTrackConstraintSet & { torch?: boolean };

const FONT = "'Poppins', Arial, sans-serif";
const BG = '#0B0F14';
const Z_INDEX = 1200;

const iconButton: CSSProperties = {
  minWidth: 44,
  minHeight: 44,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  borderRadius: 999,
  border: '1px solid rgba(255,255,255,0.28)',
  background: 'rgba(255,255,255,0.08)',
  color: '#FFFFFF',
  fontFamily: FONT,
  fontSize: 14,
  fontWeight: 500,
  padding: '0 12px',
  cursor: 'pointer',
};

const panelButton: CSSProperties = {
  ...iconButton,
  width: '100%',
  borderRadius: 12,
  padding: '0 16px',
};

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Keeps Tab and Shift+Tab inside `root` (a simple focus trap for an aria-modal dialog). */
function trapTab(event: KeyboardEvent, root: HTMLElement | null): void {
  if (event.key !== 'Tab' || !root) return;
  const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (items.length === 0) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  const inside = active instanceof Node && root.contains(active);
  if (event.shiftKey) {
    if (!inside || active === first) {
      event.preventDefault();
      last.focus();
    }
  } else if (!inside || active === last) {
    event.preventDefault();
    first.focus();
  }
}

function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Already stopped.
    }
  }
}

export default function CameraCapture({
  open,
  activeCount,
  maxPages,
  recent,
  onCapture,
  onDone,
  onClose,
  onUsePhoneCameraApp,
  onUploadInstead,
  retakePageNumber = null,
}: CameraCaptureProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  /** A track that ended on its own restarts the camera once per opening. */
  const restartedRef = useRef(false);
  const startCameraRef = useRef<() => Promise<void>>(async () => undefined);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const shutterRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  /** Bumped on every start and stop; an older start that finishes late stops its own stream. */
  const startIdRef = useRef(0);
  const facingRef = useRef<Facing>('environment');

  const [phase, setPhase] = useState<Phase>('starting');
  const [errorKind, setErrorKind] = useState<CameraErrorKind>('failed');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [canSwitch, setCanSwitch] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [flash, setFlash] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [stage, setStage] = useState({ width: 0, height: 0 });

  const retaking = typeof retakePageNumber === 'number';
  const atLimit = activeCount >= maxPages;
  /** A retake replaces a page, so the page limit does not block it. */
  const blocked = atLimit && !retaking;
  const nextPage = retaking ? retakePageNumber : activeCount + 1;
  const pageLabel = retaking ? retakePageNumber : Math.min(nextPage, maxPages);

  const stopCamera = useCallback(() => {
    startIdRef.current += 1;
    stopStream(streamRef.current);
    streamRef.current = null;
    const video = videoRef.current;
    if (video) video.srcObject = null;
    setTorchOn(false);
  }, []);

  const startCamera = useCallback(async () => {
    stopCamera();
    const startId = startIdRef.current;
    setPhase('starting');
    setTorchSupported(false);

    const secure = typeof window !== 'undefined' && window.isSecureContext === true;
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    const hasMediaDevices = Boolean(mediaDevices && typeof mediaDevices.getUserMedia === 'function');
    if (!secure || !hasMediaDevices || !mediaDevices) {
      setErrorKind(cameraErrorKind(null, { secure, hasMediaDevices }));
      setPhase('error');
      return;
    }

    const facing = facingRef.current;
    let stream: MediaStream;
    try {
      try {
        stream = await mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: facing }, width: { ideal: 4096 }, height: { ideal: 4096 } },
        });
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name !== 'OverconstrainedError') throw error;
        stream = await mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: facing } } });
      }
    } catch (error) {
      if (startId !== startIdRef.current) return;
      setErrorKind(cameraErrorKind(error, { secure, hasMediaDevices }));
      setPhase('error');
      return;
    }

    if (startId !== startIdRef.current) {
      stopStream(stream);
      return;
    }
    streamRef.current = stream;
    const video = videoRef.current;
    if (!video) {
      stopStream(stream);
      streamRef.current = null;
      return;
    }
    video.srcObject = stream;
    try {
      await video.play();
    } catch (error) {
      if (startId !== startIdRef.current) return;
      if ((error as { name?: unknown } | null)?.name !== 'AbortError') {
        stopStream(stream);
        streamRef.current = null;
        setErrorKind(cameraErrorKind(error, { secure, hasMediaDevices }));
        setPhase('error');
        return;
      }
    }
    if (startId !== startIdRef.current) return;

    const track = stream.getVideoTracks()[0];
    track?.addEventListener('ended', () => {
      // A deliberate stop or restart bumps the start id first, so only an end the OS caused gets here.
      if (startId !== startIdRef.current || !openRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!restartedRef.current) {
        restartedRef.current = true;
        void startCameraRef.current();
        return;
      }
      stopCamera();
      setErrorKind('failed');
      setPhase('error');
    });
    let torch = false;
    try {
      const caps = track?.getCapabilities?.() as TorchCapabilities | undefined;
      torch = caps?.torch === true;
    } catch {
      torch = false;
    }
    setTorchSupported(torch);
    setPhase('live');

    try {
      const devices = await mediaDevices.enumerateDevices();
      if (startId === startIdRef.current) {
        setCanSwitch(devices.filter((d) => d.kind === 'videoinput').length > 1);
      }
    } catch {
      // No switch button.
    }
  }, [stopCamera]);
  startCameraRef.current = startCamera;

  // Open: remember who opened the camera, start it. Close or unmount: stop every track, give focus back.
  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    restartedRef.current = false;
    setAnnouncement('');
    void startCamera();
    return () => {
      stopCamera();
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [open, startCamera, stopCamera]);

  // Hidden page: stop the camera. Visible again with the dialog still open: start it again.
  useEffect(() => {
    if (!open) return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stopCamera();
      else void startCamera();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [open, startCamera, stopCamera]);

  // Escape closes; Tab stays inside the dialog.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        stopCamera();
        onClose();
        return;
      }
      trapTab(event, dialogRef.current);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose, stopCamera]);

  // Focus: the shutter once the camera is live, else the close button.
  useEffect(() => {
    if (!open) return;
    if (phase === 'live') shutterRef.current?.focus();
    else if (phase === 'starting') closeRef.current?.focus();
  }, [open, phase]);

  // The guide follows the size of the camera area.
  useLayoutEffect(() => {
    if (!open) return;
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);

  const close = () => {
    stopCamera();
    onClose();
  };

  const done = () => {
    if (capturing) return;
    stopCamera();
    onDone();
  };

  const capture = async () => {
    const video = videoRef.current;
    if (!video || capturing || blocked || phase !== 'live') return;
    setCapturing(true);
    const number = nextPage;
    try {
      const image = await captureVideoFrame(video);
      onCapture(image);
      setFlash(true);
      window.setTimeout(() => setFlash(false), 150);
      try {
        navigator.vibrate?.(30);
      } catch {
        // No vibration.
      }
      setAnnouncement(COPY.camera.added(number));
    } catch (error) {
      console.warn('[enrollment-scan] capture_failed', { name: (error as { name?: unknown } | null)?.name ?? null });
    } finally {
      setCapturing(false);
    }
  };

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      const constraint: TorchConstraintSet = { torch: next };
      await track.applyConstraints({ advanced: [constraint] });
      setTorchOn(next);
    } catch {
      // Ignored: some devices report a torch they cannot switch.
    }
  };

  const switchCamera = () => {
    facingRef.current = facingRef.current === 'environment' ? 'user' : 'environment';
    void startCamera();
  };

  if (!open || typeof document === 'undefined') return null;

  const guide = guideSize(stage.width, stage.height);
  const lastFour = recent.slice(-4);

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={COPY.camera.dialog}
      style={{
        position: 'fixed',
        inset: 0,
        height: '100dvh',
        zIndex: Z_INDEX,
        background: BG,
        color: '#FFFFFF',
        fontFamily: FONT,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {/* Top bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: 'max(12px, env(safe-area-inset-top)) 16px 8px',
        }}
      >
        <button ref={closeRef} type="button" onClick={close} aria-label={COPY.camera.close} style={{ ...iconButton, padding: 0, width: 44 }}>
          <X size={22} aria-hidden="true" />
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 600 }}>{COPY.camera.page(pageLabel)}</div>
          <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.72)' }}>{COPY.camera.upTo(maxPages)}</div>
        </div>
        {phase === 'live' && torchSupported && (
          <button
            type="button"
            onClick={() => void toggleTorch()}
            aria-label={torchOn ? COPY.camera.lightOff : COPY.camera.lightOn}
            aria-pressed={torchOn}
            style={{ ...iconButton, padding: 0, width: 44 }}
          >
            {torchOn ? <FlashlightOff size={20} aria-hidden="true" /> : <Flashlight size={20} aria-hidden="true" />}
          </button>
        )}
        {phase === 'live' && canSwitch && (
          <button type="button" onClick={switchCamera} aria-label={COPY.camera.switch} style={{ ...iconButton, padding: 0, width: 44 }}>
            <SwitchCamera size={20} aria-hidden="true" />
          </button>
        )}
      </div>
      <p style={{ margin: 0, padding: '0 16px 8px', fontSize: 13, color: 'rgba(255,255,255,0.82)' }}>{COPY.camera.hint}</p>

      {/* Camera area */}
      <div ref={stageRef} style={{ position: 'relative', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            background: BG,
            visibility: phase === 'live' ? 'visible' : 'hidden',
          }}
        />
        {phase === 'live' && guide.width > 0 && (
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: '50%',
              top: '50%',
              width: guide.width,
              height: guide.height,
              transform: 'translate(-50%, -50%)',
              border: '2px solid #FFFFFF',
              borderRadius: 12,
              boxShadow: '0 0 0 9999px rgba(11,15,20,0.45)',
              pointerEvents: 'none',
            }}
          />
        )}
        {flash && (
          <div aria-hidden="true" style={{ position: 'absolute', inset: 0, background: '#FFFFFF', opacity: 0.85, pointerEvents: 'none' }} />
        )}
        {phase === 'starting' && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
            <RefreshCw size={18} aria-hidden="true" className="animate-spin" />
            <span style={{ fontSize: 14 }}>{COPY.camera.starting}</span>
          </div>
        )}
        {phase === 'error' && (
          <div
            role="alert"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 24,
            }}
          >
            <div style={{ width: '100%', maxWidth: 360, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <p style={{ margin: 0, fontSize: 15, lineHeight: 1.5 }}>{COPY.camera.error[errorKind]}</p>
              {offersPhoneCameraApp(errorKind) && (
                <button
                  type="button"
                  onClick={() => {
                    stopCamera();
                    onUsePhoneCameraApp();
                  }}
                  style={{ ...panelButton, background: '#FFFFFF', color: '#111111', border: 'none', fontWeight: 600 }}
                >
                  {COPY.camera.usePhoneCameraApp}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  stopCamera();
                  onUploadInstead();
                }}
                style={panelButton}
              >
                {COPY.camera.uploadInstead}
              </button>
              <button type="button" onClick={() => void startCamera()} style={panelButton}>
                {COPY.camera.tryAgain}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Bottom bar */}
      <div style={{ padding: '10px 16px max(16px, env(safe-area-inset-bottom))' }}>
        <p aria-live="polite" style={{ margin: '0 0 8px', minHeight: 18, fontSize: 13, textAlign: 'center', color: 'rgba(255,255,255,0.86)' }}>
          {blocked ? COPY.camera.limit(maxPages) : announcement}
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: 12 }}>
          <div style={{ display: 'flex', gap: 6, minWidth: 0, overflow: 'hidden' }}>
            {lastFour.map((page) => (
              <div key={page.localId} style={{ position: 'relative', width: 36, height: 48, flex: '0 0 auto' }}>
                {page.thumbUrl ? (
                  <img
                    src={page.thumbUrl}
                    alt={COPY.tray.pageLabel(page.number)}
                    style={{ width: 36, height: 48, objectFit: 'cover', borderRadius: 6, border: '1px solid rgba(255,255,255,0.3)' }}
                  />
                ) : (
                  <div
                    role="img"
                    aria-label={COPY.tray.pageLabel(page.number)}
                    style={{
                      width: 36,
                      height: 48,
                      borderRadius: 6,
                      border: '1px solid rgba(255,255,255,0.3)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <FileText size={16} aria-hidden="true" />
                  </div>
                )}
                <span
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    right: -3,
                    bottom: -3,
                    width: 12,
                    height: 12,
                    borderRadius: 999,
                    background: CHIP_TONE_STYLE[page.tone].color,
                    border: `2px solid ${BG}`,
                  }}
                />
              </div>
            ))}
          </div>
          <button
            ref={shutterRef}
            type="button"
            onClick={() => void capture()}
            disabled={capturing || blocked || phase !== 'live'}
            aria-label={COPY.camera.shutter(pageLabel)}
            style={{
              width: 72,
              height: 72,
              borderRadius: 999,
              border: '4px solid rgba(255,255,255,0.9)',
              background: capturing || blocked || phase !== 'live' ? 'rgba(255,255,255,0.35)' : '#FFFFFF',
              boxShadow: `0 0 0 3px ${BG} inset`,
              cursor: capturing || blocked || phase !== 'live' ? 'default' : 'pointer',
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={done}
              disabled={capturing}
              style={{
                ...iconButton,
                background: '#FFFFFF',
                color: '#111111',
                border: 'none',
                fontWeight: 600,
                padding: '0 16px',
                opacity: capturing ? 0.6 : 1,
                cursor: capturing ? 'default' : 'pointer',
              }}
            >
              <Check size={18} aria-hidden="true" />
              {COPY.camera.done(activeCount)}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
