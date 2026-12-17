/**
 * PatientEpisodeSection — the real-patient Episode panel (Wave C / G9).
 *
 * For ED-transitions patients: fetches `GET /episode/:patientId`, renders
 * the SAME `EpisodePanel` the simulation uses (day columns, close-out
 * card), a "Download receipt" link, and the Documentation card (one copy
 * button per snippet). Renders nothing on 404 or flag off — same
 * self-hiding contract as `HeatherHandledStrip`.
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, FileText, Receipt } from 'lucide-react';
import {
  fetchEdEpisodeStatus,
  fetchPatientEpisode,
  fetchPatientEpisodeReceiptBlob,
  type PatientEpisodeResponse,
} from '../../api/ed-episode';
import EpisodeBillingCard from './EpisodeBillingCard';
import EpisodePanel from './EpisodePanel';
import { ActionButton, CardHeader, Spinner } from './primitives';
import '../../lib/command-center/tokens.css';

function DocumentationCard({ snippets }: { snippets: string[] }) {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  const copy = useCallback((text: string, index: number) => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedIndex(index);
        window.setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 2000);
      })
      .catch(() => {
        // Clipboard permission denied or unavailable — the snippet is still
        // selectable text on the card, so nothing is truly lost.
      });
  }, []);

  if (snippets.length === 0) return null;

  return (
    <div className="cc-card p-5">
      <CardHeader
        icon={<FileText size={16} style={{ color: 'var(--cc-lavender-deep)' }} aria-hidden />}
        title="Documentation"
        count={`${snippets.length}`}
      />
      <div className="mt-3 flex flex-col gap-3">
        {snippets.map((snippet, index) => (
          <div
            key={index}
            style={{
              borderRadius: 12,
              border: '1px solid var(--cc-line, #E6E1DC)',
              background: 'var(--cc-paper-2, #F7F4F1)',
              padding: 12,
            }}
          >
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{snippet}</p>
            <button
              type="button"
              onClick={() => copy(snippet, index)}
              style={{
                marginTop: 8,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 11px',
                borderRadius: 999,
                border: '1px solid var(--cc-line-strong, #D8D2CB)',
                background: '#fff',
                color: 'var(--cc-ink, #2B2A29)',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {copiedIndex === index ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
              {copiedIndex === index ? 'Copied' : 'Copy'}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function PatientEpisodeSection({ patientId }: { patientId: string }) {
  const [enabled, setEnabled] = useState(false);
  const [episode, setEpisode] = useState<PatientEpisodeResponse | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchEdEpisodeStatus()
      .then((status) => {
        if (cancelled || !status.enabled) return null;
        setEnabled(true);
        return fetchPatientEpisode(patientId);
      })
      .then((res) => {
        if (!cancelled && res) setEpisode(res);
      })
      .catch(() => {
        // 404 (no protocol / unknown patient) or the flag being off both
        // mean "render nothing" — same contract as HeatherHandledStrip.
        if (!cancelled) setEpisode(null);
      });
    return () => {
      cancelled = true;
    };
  }, [patientId]);

  const downloadReceipt = useCallback(() => {
    setDownloadError(null);
    fetchPatientEpisodeReceiptBlob(patientId)
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank', 'noopener');
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      })
      .catch(() => setDownloadError('Could not download the receipt.'));
  }, [patientId]);

  if (!enabled) return null;
  if (!episode) {
    return (
      <div className="cc-card p-5" style={{ display: 'flex', justifyContent: 'center' }}>
        <Spinner />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="cc-card p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardHeader
            icon={<FileText size={16} style={{ color: 'var(--cc-lavender-deep)' }} aria-hidden />}
            title="Episode"
            count={episode.patientLabel}
          />
          <ActionButton onClick={downloadReceipt}>
            <Receipt size={15} aria-hidden /> Download receipt
          </ActionButton>
        </div>
        {downloadError && (
          <p style={{ marginTop: 8, fontSize: 12.5, color: '#D2553F' }}>{downloadError}</p>
        )}
        <div style={{ marginTop: 16 }}>
          <EpisodePanel episode={episode} />
        </div>
      </div>

      <DocumentationCard snippets={episode.documentation} />

      {/*
        G10 — TCM elements for an inpatient/observation discharge. Self-hiding:
        its route 404s on every ED treat-and-release preset, so this renders
        nothing for preset 7 patients and needs no condition here.
      */}
      <EpisodeBillingCard patientId={patientId} />
    </div>
  );
}
