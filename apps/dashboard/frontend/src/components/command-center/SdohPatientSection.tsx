/**
 * Patient profile — SDOH codes (FEATURE_SDOH_CODE_CAPTURE). Self-hiding: renders
 * nothing when the flag is off (the endpoint 404s) or the patient has no
 * captures. "Copy all accepted" gives one paste-ready block for the chart.
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, ClipboardCopy, HeartHandshake } from 'lucide-react';
import { getPatientSdoh, type SdohCaptureView } from '../../api/sdoh-codes';
import { copyText, SdohCaptureCard } from './SdohCaptureCard';
import { CardHeader } from './primitives';

export default function SdohPatientSection({ patientId }: { patientId: string }) {
  const [captures, setCaptures] = useState<SdohCaptureView[]>([]);
  const [bundle, setBundle] = useState('');
  const [copied, setCopied] = useState(false);

  const load = useCallback(() => {
    getPatientSdoh(patientId)
      .then((res) => {
        setCaptures(res.captures);
        setBundle(res.acceptedBundle);
      })
      .catch(() => setCaptures([]));
  }, [patientId]);

  useEffect(() => {
    load();
  }, [load]);

  if (captures.length === 0) return null;
  const open = captures.filter((c) => c.status === 'suggested').length;

  return (
    <div className="border-t p-5 sm:p-6" style={{ borderColor: 'var(--cc-line)' }}>
      <CardHeader
        icon={<HeartHandshake size={16} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />}
        title="SDOH codes"
        count={open > 0 ? `${open} to review` : undefined}
        action={
          bundle ? (
            <button
              type="button"
              onClick={async () => {
                if (await copyText(bundle)) {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1800);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-sm font-semibold"
              style={{ color: 'var(--cc-sky-deep)', border: '1px solid var(--cc-line-strong)', background: 'var(--cc-card)' }}
            >
              {copied ? <Check size={14} aria-hidden /> : <ClipboardCopy size={14} aria-hidden />}
              {copied ? 'Copied' : 'Copy all accepted'}
            </button>
          ) : undefined
        }
      />
      <div className="mt-4 flex flex-col gap-3">
        {captures
          .filter((c) => c.status === 'suggested' || c.status === 'accepted')
          .map((c) => (
            <SdohCaptureCard key={c.id} capture={c} onChanged={() => load()} />
          ))}
      </div>
    </div>
  );
}
