/**
 * Clinical Studio — its own page under My Patients.
 *
 * It used to be a tab inside the Admin console; as of 2026-08-24 the studio is
 * a first-class clinician surface (running a scenario call against the test org
 * and scoring it is clinical work, not administration), so any clinician the
 * server admits reaches it here at /studio. It is also the entire app surface
 * for the studio-only `clinical_reviewer` role (CS5).
 *
 * The server owns the access decision — /status answers with the
 * FEATURE_CLINICAL_STUDIO flag AND whether this role may run a session — so
 * this page asks rather than re-deriving it from the role client-side.
 */
import { useEffect, useState } from 'react';
import { api } from '../api';
import ClinicalStudioTab from '../components/admin/ClinicalStudioTab';
import { PageHeader, PageShell, Spinner } from '../components/command-center/primitives';
import { Lock } from 'lucide-react';

type StudioStatus = 'loading' | 'available' | 'unavailable';

export default function StudioPage() {
  const [status, setStatus] = useState<StudioStatus>('loading');

  useEffect(() => {
    let cancelled = false;
    api
      .request<{ enabled: boolean }>('/api/clinical-studio/status')
      .then((res) => {
        if (!cancelled) setStatus(res.enabled ? 'available' : 'unavailable');
      })
      .catch(() => {
        // A 404 here is the flag gate, a 403 is the role gate — either way the
        // studio is simply not available to this person right now.
        if (!cancelled) setStatus('unavailable');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="cc-root">
      <PageShell>
        {/* ClinicalStudioTab owns the masthead once it renders (the library and
            the review screen each carry their own title), so this page only
            supplies one for its loading / unavailable states. */}
        {status !== 'available' && (
          <PageHeader eyebrow="My Patients · Clinical Studio" title="Clinical Studio" />
        )}

        {status === 'loading' && <Spinner />}

        {status === 'unavailable' && (
          <div className="cc-card cc-empty">
            <span
              className="mb-2 flex h-11 w-11 items-center justify-center rounded-2xl"
              style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deep)' }}
            >
              <Lock size={20} aria-hidden />
            </span>
            <strong>Clinical Studio isn’t available for your account.</strong>
            <p className="max-w-[60ch]">
              It may be switched off for this environment, or your role may not include studio
              access. Ask an administrator if you think you should have it.
            </p>
          </div>
        )}

        {status === 'available' && <ClinicalStudioTab />}
      </PageShell>
    </div>
  );
}
