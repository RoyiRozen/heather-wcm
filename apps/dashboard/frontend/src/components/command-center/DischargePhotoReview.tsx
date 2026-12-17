/**
 * Patient-sent papers: the care-team review page (FEATURE_DISCHARGE_PHOTOS),
 * at /clinician-dashboard/discharge-photos.
 *
 * Discharge papers patients texted to Heather that are waiting for a look
 * (ready, held for a name mismatch, or unreadable), plus photos patients sent
 * of their body for the care team. Org-scoped server-side. Refreshes every
 * 60 s. The shell already draws the brand waves.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Camera } from 'lucide-react';
import {
  getDischargePhotoQueue,
  type DischargePhotoQueueRow,
  type PacketView,
  type QueueFilter,
} from '../../api/discharge-photos';
import { BODY_PHOTO_ROW, PAGE_TITLE, QUEUE_EMPTY, formatPhotoTime } from '../../lib/command-center/dischargePhotos';
import { DischargePhotoPacketCard } from './DischargePhotoPacketCard';
import SecurePhoto from './SecurePhoto';
import { PageHeader, PageShell } from './primitives';
import '../../lib/command-center/tokens.css';

const FILTERS: Array<{ key: QueueFilter; title: string }> = [
  { key: 'to_review', title: 'To review' },
  { key: 'all', title: 'All, last 30 days' },
];

const REFRESH_MS = 60_000;

/** The app routes on pathname + popstate (no router). */
function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function openPatient(patientId: string) {
  navigate(`/clinician-dashboard/patient/${patientId}#discharge-papers`);
}

export default function DischargePhotoReview() {
  const [filter, setFilter] = useState<QueueFilter>('to_review');
  const [rows, setRows] = useState<DischargePhotoQueueRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await getDischargePhotoQueue(filter);
      setRows(res.rows);
      setError(null);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        setRows([]);
        setError(null);
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load patient-sent papers');
    }
  }, [filter]);

  useEffect(() => {
    setRows(null);
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const replace = (updated: PacketView) => {
    setRows((prev) =>
      prev ? prev.map((row) => (row.kind === 'packet' && row.packet.id === updated.id ? { ...row, packet: updated } : row)) : prev
    );
    void load();
  };

  return (
    <div className="cc-root cc-root--fill">
      <PageShell>
        <PageHeader
          eyebrow={`${PAGE_TITLE} · Review`}
          title={PAGE_TITLE}
          sub="Discharge papers patients texted to Heather, read from their photos and not from the hospital record, plus photos patients sent for the care team to look at."
        />

        {error && (
          <div className="cc-banner cc-banner--error mb-6" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Filter papers">
          {FILTERS.map((f) => {
            const active = filter === f.key;
            return (
              <button
                key={f.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(f.key)}
                className="rounded-full px-3.5 py-1.5 text-sm font-semibold transition-colors"
                style={{
                  color: active ? '#fff' : 'var(--cc-ink-soft)',
                  background: active ? 'var(--cc-ink)' : 'var(--cc-card)',
                  border: `1px solid ${active ? 'var(--cc-ink)' : 'var(--cc-line-strong)'}`,
                }}
              >
                {f.title}
              </button>
            );
          })}
        </div>

        {rows === null ? (
          !error && (
            <div className="mt-6 flex flex-col gap-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="cc-card cc-skel" style={{ height: 120 }} aria-hidden />
              ))}
            </div>
          )
        ) : rows.length === 0 ? (
          <div className="cc-card mt-6 p-8 text-center">
            <Camera size={28} className="mx-auto" style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
            <p className="mt-3" style={{ fontSize: 16, fontWeight: 600, color: 'var(--cc-ink)' }}>
              {QUEUE_EMPTY}
            </p>
          </div>
        ) : (
          <div className="mt-6 flex flex-col gap-3">
            {rows.map((row) =>
              row.kind === 'packet' ? (
                <DischargePhotoPacketCard
                  key={`packet-${row.packet.id}`}
                  packet={row.packet}
                  showPatient
                  patientName={row.patientName}
                  onChanged={replace}
                  onOpenPatient={openPatient}
                />
              ) : (
                <article key={`photo-${row.photo.id}`} className="cc-card flex items-start gap-4 p-5">
                  <SecurePhoto mediaId={row.photo.id} alt="Photo the patient texted for the care team" />
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      className="font-semibold underline-offset-2 hover:underline"
                      style={{ fontSize: 15, color: 'var(--cc-ink)' }}
                      onClick={() => openPatient(row.patientId)}
                    >
                      {row.patientName}
                    </button>
                    <p className="mt-1 text-sm leading-snug" style={{ color: 'var(--cc-ink)' }}>
                      {BODY_PHOTO_ROW}
                    </p>
                    <p className="mt-0.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                      {formatPhotoTime(row.photo.receivedAt)}
                    </p>
                  </div>
                </article>
              )
            )}
          </div>
        )}
      </PageShell>
    </div>
  );
}
