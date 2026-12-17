/**
 * Patient profile: discharge papers the patient texted (FEATURE_DISCHARGE_PHOTOS).
 *
 * Self-hiding: renders nothing when the flag is off (the endpoint 404s) or the
 * patient has sent no papers and no body photos. Live updates come from the
 * `discharge_photo:update` socket event (refetch after a 500 ms debounce); the
 * card also polls (`nextPhotoPollDelayMs`) because the socket's polling
 * fallback does not replay custom events. Body photos are shown to the care
 * team only; Heather never looks at them. Opened from the bell link
 * (`#discharge-papers`), the card scrolls itself into view once after its
 * first successful load.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { Camera } from 'lucide-react';
import {
  getPatientDischargePhotos,
  type DischargePhotoUpdateEvent,
  type MediaView,
  type PacketView,
} from '../../api/discharge-photos';
import { dashboardWS } from '../../lib/dashboard-websocket';
import {
  BODY_PHOTO_ROW,
  CARD_SUBTITLE,
  CARD_TITLE,
  applyPhotoEvent,
  formatPhotoTime,
  nextPhotoPollDelayMs,
} from '../../lib/command-center/dischargePhotos';
import { DischargePhotoPacketCard } from './DischargePhotoPacketCard';
import SecurePhoto from './SecurePhoto';
import { CardHeader } from './primitives';

const EVENT_DEBOUNCE_MS = 500;

export default function DischargePhotosSection({ patientId }: { patientId: string }) {
  const [enabled, setEnabled] = useState(true);
  const [packets, setPackets] = useState<PacketView[]>([]);
  const [bodyPhotos, setBodyPhotos] = useState<MediaView[]>([]);
  const [loadedAt, setLoadedAt] = useState(0);
  const debounceRef = useRef<number | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  // Bell link (#discharge-papers): scroll to the card once, after the first successful load.
  const [firstOkLoad, setFirstOkLoad] = useState(false);
  const scrolledRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await getPatientDischargePhotos(patientId);
      setPackets(res.packets);
      setBodyPhotos(res.bodyPhotos);
      setFirstOkLoad(true);
    } catch (error) {
      // Flag off (404): hide for good on this page. Anything else: keep what is shown.
      if ((error as { status?: number })?.status === 404) {
        setEnabled(false);
        setPackets([]);
        setBodyPhotos([]);
      }
    } finally {
      setLoadedAt(Date.now());
    }
  }, [patientId]);

  useEffect(() => {
    setEnabled(true);
    setPackets([]);
    setBodyPhotos([]);
    setFirstOkLoad(false);
    scrolledRef.current = false;
    void load();
  }, [patientId, load]);

  useEffect(() => {
    if (!firstOkLoad || scrolledRef.current) return;
    scrolledRef.current = true;
    if (typeof window === 'undefined' || window.location.hash !== '#discharge-papers') return;
    cardRef.current?.scrollIntoView({ block: 'start' });
  }, [firstOkLoad]);

  useEffect(() => {
    if (!enabled) return;
    dashboardWS.connect().catch(() => {
      // The card polls too.
    });
    const off = dashboardWS.on('discharge_photo:update', (payload: DischargePhotoUpdateEvent) => {
      if (!applyPhotoEvent(patientId, payload)) return;
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        debounceRef.current = null;
        void load();
      }, EVENT_DEBOUNCE_MS);
    });
    return () => {
      off();
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [enabled, patientId, load]);

  useEffect(() => {
    if (!enabled || loadedAt === 0) return;
    const delay = nextPhotoPollDelayMs(packets, Date.now());
    if (delay === null) return;
    const id = window.setTimeout(() => void load(), delay);
    return () => window.clearTimeout(id);
  }, [enabled, packets, loadedAt, load]);

  const replace = (updated: PacketView) => {
    setPackets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
  };

  if (!enabled || (packets.length === 0 && bodyPhotos.length === 0)) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-5 sm:p-6"
      id="discharge-papers"
      ref={cardRef}
    >
      <CardHeader icon={<Camera size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />} title={CARD_TITLE} />
      <p className="mt-1 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
        {CARD_SUBTITLE}
      </p>

      {packets.length > 0 && (
        <div className="mt-4 flex flex-col gap-3">
          {packets.map((packet) => (
            <DischargePhotoPacketCard key={packet.id} packet={packet} onChanged={replace} />
          ))}
        </div>
      )}

      {bodyPhotos.length > 0 && (
        <div className="mt-4 flex flex-col gap-3">
          {bodyPhotos.map((photo) => (
            <div
              key={photo.id}
              className="flex items-start gap-3 rounded-xl p-3"
              style={{ border: '1px solid var(--cc-line)', background: 'var(--cc-paper)' }}
            >
              <SecurePhoto mediaId={photo.id} alt="Photo the patient texted for the care team" size={72} />
              <div className="min-w-0 text-sm leading-snug">
                <p style={{ color: 'var(--cc-ink)' }}>{BODY_PHOTO_ROW}</p>
                <p className="mt-0.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                  {formatPhotoTime(photo.receivedAt)}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </motion.div>
  );
}
