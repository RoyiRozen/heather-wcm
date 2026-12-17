/**
 * /signup — switches between the real self-serve funnel (when the backend's
 * FEATURE_B2C_SIGNUP flag is on) and the early-access capture form (when off).
 * The probe is GET /api/signup/availability: 200 when open, 503 when closed.
 */

import { useEffect, useState } from 'react';
import SignupFunnel from './SignupFunnel';
import SignupEarlyAccess from './SignupEarlyAccess';

export default function SignupPage() {
  const [open, setOpen] = useState<boolean | null>(null);

  useEffect(() => {
    fetch('/api/signup/availability')
      .then((r) => setOpen(r.ok))
      .catch(() => setOpen(false));
  }, []);

  if (open === null) {
    return <div style={{ padding: '2rem', textAlign: 'center', fontFamily: 'Poppins, sans-serif' }}>Loading…</div>;
  }
  return open ? <SignupFunnel /> : <SignupEarlyAccess />;
}
