/**
 * A patient-sent photo (FEATURE_DISCHARGE_PHOTOS), fetched only when its
 * thumbnail scrolls into view or is enlarged, then shown through an object URL.
 *
 * The API is bearer-only, so the bytes come from `fetchDischargePhotoBlob`
 * (token in a header, never in a URL). The object URL is revoked on unmount
 * and whenever it changes (the SecureRecordingAudio lifecycle). Every view is
 * audited server-side. Click to enlarge in a portal; Escape or the close
 * button closes it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ImageOff, RotateCw, X } from 'lucide-react';
import { PHOTO_LOAD_FAILED_MESSAGE, PhotoFormatError, fetchDischargePhotoBlob } from '../../api/discharge-photos';

type LoadState = 'idle' | 'loading' | 'loaded' | 'error';

export default function SecurePhoto({
  mediaId,
  alt,
  size = 96,
}: {
  mediaId: string;
  /** Plain description for screen readers (never patient text). */
  alt: string;
  size?: number;
}) {
  const holderRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<LoadState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Revoke the previous object URL whenever it changes, and on unmount.
  useEffect(
    () => () => {
      if (src) URL.revokeObjectURL(src);
    },
    [src]
  );

  // Fetch only once the thumbnail is on screen (or is enlarged).
  useEffect(() => {
    const node = holderRef.current;
    if (!node || visible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '120px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  // One fetch per (media id, attempt) once wanted. A new media id or Retry starts over.
  useEffect(() => {
    if (!visible) return;
    let active = true;
    setSrc(null);
    setState('loading');
    setError(null);
    fetchDischargePhotoBlob(mediaId)
      .then((blob) => {
        if (!active) return;
        setSrc(URL.createObjectURL(blob));
        setState('loaded');
      })
      .catch((err: unknown) => {
        if (!active) return;
        setState('error');
        setError(err instanceof PhotoFormatError ? err.message : PHOTO_LOAD_FAILED_MESSAGE);
      });
    return () => {
      active = false;
    };
  }, [visible, mediaId, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const enlarge = useCallback(() => {
    setVisible(true);
    setExpanded(true);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  const isFormatError = state === 'error' && error !== PHOTO_LOAD_FAILED_MESSAGE;

  return (
    <>
      <div ref={holderRef} className="flex flex-col items-start gap-1.5" style={{ width: size }}>
        {state === 'error' ? (
          <div
            className="flex flex-col items-center justify-center gap-1 rounded-lg p-2 text-center"
            style={{ width: size, height: size, background: 'var(--cc-paper)', border: '1px solid var(--cc-line-strong)' }}
          >
            <ImageOff size={18} aria-hidden style={{ color: 'var(--cc-ink-faint)' }} />
          </div>
        ) : (
          <button
            type="button"
            onClick={enlarge}
            className="overflow-hidden rounded-lg transition-shadow hover:shadow-[var(--cc-shadow-md)]"
            style={{ width: size, height: size, border: '1px solid var(--cc-line-strong)', background: 'var(--cc-paper)', padding: 0 }}
            aria-label={`Enlarge: ${alt}`}
          >
            {src ? (
              <img src={src} alt={alt} className="h-full w-full object-cover" draggable={false} />
            ) : (
              <div className="cc-skel h-full w-full" aria-hidden />
            )}
          </button>
        )}
        {state === 'error' && (
          <div role="alert" className="text-[12px] leading-snug" style={{ color: 'var(--cc-red)' }}>
            {error}
            {!isFormatError && (
              <button
                type="button"
                onClick={retry}
                className="ml-1 inline-flex items-center gap-1 font-semibold hover:underline"
                style={{ color: 'var(--cc-sky-deep)' }}
              >
                <RotateCw size={12} aria-hidden /> Retry
              </button>
            )}
          </div>
        )}
      </div>

      {expanded &&
        createPortal(
          <div
            className="cc-portal fixed inset-0 z-[1000] flex items-center justify-center p-4"
            style={{ background: 'rgba(31, 43, 55, 0.72)' }}
            role="dialog"
            aria-modal="true"
            aria-label={alt}
            onClick={() => setExpanded(false)}
          >
            <div className="relative max-h-full max-w-full" onClick={(event) => event.stopPropagation()}>
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="absolute right-2 top-2 inline-flex h-9 w-9 items-center justify-center rounded-full"
                style={{ background: 'var(--cc-card)', color: 'var(--cc-ink)', border: '1px solid var(--cc-line-strong)' }}
                aria-label="Close photo"
                autoFocus
              >
                <X size={18} aria-hidden />
              </button>
              {src ? (
                <img
                  src={src}
                  alt={alt}
                  className="block rounded-lg"
                  style={{ maxWidth: 'min(92vw, 1100px)', maxHeight: '88vh', objectFit: 'contain', background: '#fff' }}
                  draggable={false}
                />
              ) : state === 'error' ? (
                <div className="rounded-lg p-6 text-sm" role="alert" style={{ background: 'var(--cc-card)', color: 'var(--cc-red)' }}>
                  {error}
                </div>
              ) : (
                <div className="cc-skel rounded-lg" style={{ width: 'min(80vw, 640px)', height: '60vh' }} aria-hidden />
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
