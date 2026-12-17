/**
 * EpisodeBillingCard — the TCM elements and candidate code for ONE real
 * patient's inpatient/observation discharge episode (Part G, G10).
 *
 * Renders only when `GET /episode/:patientId/billing` answers. That route 404s
 * for every ED treat-and-release preset, so the repo rule "ED treat-and-release
 * never starts a TCM period" is enforced by the card never appearing — there is
 * no copy here explaining the exception, because there is nothing to explain.
 *
 * Every supported line carries "needs attestation": AI minutes are never
 * silently staff minutes, which is the same rule the billing simulation
 * enforces. Shadow dollars are round estimates, labelled as such.
 *
 * Brand: warm accents only — Coral-deep `#D2553F` for a gap, sand `#B57A43` for
 * an attestation, sage `#4E8C73` for a met element. No traffic-light colors, no
 * colored left strokes.
 */
import { useEffect, useState } from 'react';
import { Receipt } from 'lucide-react';
import {
  fetchPatientEpisodeBilling,
  type BillingCodeLine,
  type BillingRequirementStatus,
  type EpisodeBillingResponse,
} from '../../api/ed-episode';
import { CardHeader } from './primitives';
import '../../lib/command-center/tokens.css';

const STATUS_STYLE: Record<BillingRequirementStatus, { label: string; fg: string; bg: string }> = {
  met: { label: 'Met', fg: '#4E8C73', bg: '#E5F0EA' },
  needs_attestation: { label: 'Needs attestation', fg: '#B57A43', bg: '#F8EADB' },
  not_met: { label: 'Not met', fg: '#D2553F', bg: '#FBE7E0' },
};

const READINESS_LABEL: Record<BillingCodeLine['readiness'], string> = {
  ready: 'Ready',
  ready_pending_attestation: 'Ready, pending attestation',
  not_ready: 'Not ready',
  not_applicable: 'Not applicable',
};

function Pill({ status }: { status: BillingRequirementStatus }) {
  const style = STATUS_STYLE[status];
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 9px',
        borderRadius: 999,
        background: style.bg,
        color: style.fg,
        fontSize: 11.5,
        fontWeight: 600,
        whiteSpace: 'nowrap',
      }}
    >
      {style.label}
    </span>
  );
}

function CodeBlock({ code, selected }: { code: BillingCodeLine; selected: boolean }) {
  return (
    <div
      style={{
        borderRadius: 12,
        border: `1px solid ${selected ? '#A7CFF2' : 'var(--cc-line, #E6E1DC)'}`,
        background: 'var(--cc-paper-2, #F7F4F1)',
        padding: 14,
      }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--cc-ink, #2B2A29)' }}>
            CPT {code.cpt}
          </span>
          {selected && (
            <span style={{ marginLeft: 8, fontSize: 11.5, fontWeight: 600, color: '#4E7BA6' }}>
              Candidate code
            </span>
          )}
        </div>
        <span style={{ fontSize: 12, color: 'var(--cc-ink-soft, #6B6560)' }}>
          {READINESS_LABEL[code.readiness]}
          {code.units > 0 && ` · est. $${code.estShadowDollars} (shadow)`}
        </span>
      </div>
      <p style={{ margin: '4px 0 10px', fontSize: 12.5, color: 'var(--cc-ink-soft, #6B6560)' }}>
        {code.descriptor}
      </p>
      <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {code.requirements.map((requirement) => (
          <li key={requirement.key} className="flex flex-wrap items-start justify-between gap-2">
            <div style={{ flex: '1 1 260px', minWidth: 0 }}>
              <p style={{ margin: 0, fontSize: 13, fontWeight: 600 }}>{requirement.label}</p>
              <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--cc-ink-soft, #6B6560)' }}>
                {requirement.evidence}
              </p>
            </div>
            <Pill status={requirement.status} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function EpisodeBillingCard({ patientId }: { patientId: string }) {
  const [billing, setBilling] = useState<EpisodeBillingResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPatientEpisodeBilling(patientId)
      .then((result) => {
        if (!cancelled) setBilling(result);
      })
      .catch(() => {
        // 404 for an ED treat-and-release preset, flag off, or no discharge
        // date on file — all of them mean "render nothing".
        if (!cancelled) setBilling(null);
      });
    return () => {
      cancelled = true;
    };
  }, [patientId]);

  if (!billing) return null;

  const { evaluation } = billing;
  const reachedContacts = billing.contacts.filter((contact) => contact.reached).length;

  return (
    <div className="cc-card p-5 sm:p-6">
      <CardHeader
        icon={<Receipt size={16} style={{ color: 'var(--cc-lavender-deep)' }} aria-hidden />}
        title="Episode billing"
        count={evaluation.selectedCode ?? 'No code yet'}
      />
      <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--cc-ink-soft, #6B6560)' }}>
        Transitional care period {evaluation.periodStart} to {evaluation.periodEnd}. Interactive
        contact due by {evaluation.contactDeadline}; face-to-face visit by{' '}
        {evaluation.visitDeadlineHighComplexity} (99496) or{' '}
        {evaluation.visitDeadlineModerateComplexity} (99495).
      </p>

      <p
        style={{
          margin: '12px 0 0',
          padding: '8px 12px',
          borderRadius: 10,
          background: '#F8EADB',
          color: '#B57A43',
          fontSize: 12.5,
          fontWeight: 600,
        }}
      >
        Needs attestation: {reachedContacts} of {billing.contacts.length} recorded contacts were
        Heather calls. AI minutes are never counted as staff or practitioner time; a person must
        attest to every supported element before anything is billed. Dollar figures are round
        shadow estimates, not a fee schedule.
      </p>

      <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {evaluation.cpts.map((code) => (
          <CodeBlock
            key={code.cpt}
            code={code}
            selected={evaluation.selectedCode === code.cpt}
          />
        ))}
      </div>

      {evaluation.warnings.length > 0 && (
        <ul
          style={{
            margin: '12px 0 0',
            paddingLeft: 18,
            fontSize: 12,
            color: 'var(--cc-ink-soft, #6B6560)',
          }}
        >
          {evaluation.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      <p style={{ margin: '10px 0 0', fontSize: 11.5, color: 'var(--cc-ink-soft, #6B6560)' }}>
        Catalog {evaluation.catalogVersion}. Read-only shadow view.
      </p>
    </div>
  );
}
