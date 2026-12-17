/**
 * Shadow billing — CCM/RPM monthly panel (Brock call Jul 1 2026).
 *
 * Extends the pilot scoreboard's "Shadow TCM billing" story to the CCM/RPM
 * families: per-patient month rows with recorded interactive minutes,
 * weight-reading days, ready CPT codes, estimated shadow $, and a one-click
 * copy of the deterministic Epic-pasteable monthly note.
 *
 * Brand rules: cc tokens + Poppins, pill badges for status (no colored left
 * strokes), deepened accents for colored text, pale tints for fills only.
 * Everything shown is SHADOW accounting — drafts for biller review, never
 * claims.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ClipboardCheck, ClipboardCopy, FileText, Receipt, RefreshCw } from 'lucide-react';
import { api, type BillingMonthSummary } from '../../api';
import '../../lib/command-center/tokens.css';

function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

const NUMERIC_HEADERS = new Set(['Minutes', 'Calls', 'Weight days', 'Est. $']);

function CodePill({ code }: { code: string }) {
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '3px 10px',
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 700,
        fontVariantNumeric: 'tabular-nums',
        color: '#3d705b',
        background: 'var(--cc-green-bg)',
        marginRight: 6,
      }}
    >
      {code}
    </span>
  );
}

export default function ShadowBillingPanel() {
  const [month, setMonth] = useState<string>(currentMonth());
  const [rows, setRows] = useState<BillingMonthSummary[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedPatientId, setCopiedPatientId] = useState<string | null>(null);

  const load = useCallback(
    async (refresh: boolean) => {
      refresh ? setRefreshing(true) : setLoading(true);
      setError(null);
      try {
        const result = await api.getBillingSummaries(month, refresh);
        setRows(result.summaries);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load shadow billing');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [month]
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const handleCopyNote = async (patientId: string) => {
    try {
      const detail = await api.getPatientBillingSummary(patientId, month);
      await navigator.clipboard.writeText(detail.note);
      setCopiedPatientId(patientId);
      window.setTimeout(() => setCopiedPatientId((current) => (current === patientId ? null : current)), 2000);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to copy note');
    }
  };

  const totalShadow = (rows ?? []).reduce((sum, row) => sum + row.estShadowDollars, 0);

  return (
    <section className="mt-10">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2
          className="flex flex-wrap items-center gap-x-2 gap-y-1"
          style={{ fontSize: 18, fontWeight: 600, color: 'var(--cc-ink)' }}
        >
          <FileText size={18} style={{ color: 'var(--cc-sky-deep)' }} aria-hidden />
          Shadow billing (CCM / RPM)
          <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500, fontSize: 13 }}>
            · draft monthly notes, ready to paste into Epic
          </span>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            aria-label="Billing month"
            className="h-10 rounded-xl border bg-white px-3"
            style={{ fontSize: 14, color: 'var(--cc-ink)', borderColor: 'var(--cc-line-strong)', fontFamily: 'inherit' }}
          />
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={loading || refreshing}
            className="cc-btn"
            style={{ minHeight: 40, cursor: refreshing ? 'wait' : undefined }}
          >
            <RefreshCw size={15} className={refreshing ? 'animate-spin' : undefined} aria-hidden />
            {refreshing ? 'Recomputing…' : 'Recompute month'}
          </button>
        </div>
      </div>

      <div className="cc-card p-6">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
          <div className="min-w-0 max-w-[80ch]" style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--cc-ink-soft)' }}>
            SHADOW accounting only: every note is a draft for biller review, never a claim.
            Attestation items stay unchecked until confirmed.
          </div>
          <div className="cc-mono shrink-0" style={{ fontSize: 15, fontWeight: 700, color: 'var(--cc-sky-deep)' }}>
            Est. ${totalShadow.toLocaleString(undefined, { maximumFractionDigits: 0 })} this month
          </div>
        </div>

        {error && (
          <div className="cc-banner cc-banner--error mb-4" role="alert">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {loading ? (
          <div className="flex flex-col gap-3" role="status" aria-label="Loading shadow billing">
            {Array.from({ length: 3 }).map((_, i) => (
              <span key={i} className="cc-skel" style={{ display: 'block', width: '100%', height: 40, borderRadius: 10 }} />
            ))}
          </div>
        ) : !rows || rows.length === 0 ? (
          <div className="cc-empty">
            <Receipt size={28} style={{ color: 'var(--cc-ink-faint)' }} aria-hidden />
            <strong>No shadow-billing rows for {month} yet</strong>
            <span>Hit “Recompute month” to evaluate patients with call activity.</span>
          </div>
        ) : (
          <div className="cc-scroll overflow-x-auto rounded-xl" style={{ border: '1px solid var(--cc-line)' }}>
            <table className="w-full" style={{ borderCollapse: 'separate', borderSpacing: 0, minWidth: 760 }}>
              <thead>
                <tr>
                  {['Patient', 'Minutes', 'Calls', 'Weight days', 'Ready codes', 'Est. $', ''].map(
                    (header) => {
                      const numeric = NUMERIC_HEADERS.has(header);
                      return (
                        <th
                          key={header}
                          className={`px-4 py-3 ${numeric ? 'text-right' : 'text-left'}`}
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            letterSpacing: '0.06em',
                            textTransform: 'uppercase',
                            whiteSpace: 'nowrap',
                            color: 'var(--cc-ink-soft)',
                            background: '#f7f8fa',
                            borderBottom: '1px solid var(--cc-line)',
                          }}
                        >
                          {header}
                        </th>
                      );
                    }
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr
                    key={row.patientId}
                    className="transition-colors hover:bg-[var(--cc-sky-bg)]"
                    style={{ height: 52, boxShadow: index > 0 ? 'inset 0 1px 0 var(--cc-line)' : undefined }}
                  >
                    <td className="px-4 py-2.5" style={{ fontSize: 14, fontWeight: 600, color: 'var(--cc-ink)' }}>
                      {row.patientName}
                      {row.mrn && (
                        <span style={{ color: 'var(--cc-ink-soft)', fontWeight: 500, fontSize: 12 }}>
                          {' '}· {row.mrn}
                        </span>
                      )}
                    </td>
                    <td className="cc-mono px-4 py-2.5 text-right" style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>
                      {row.interactiveMinutes.toFixed(1)}
                    </td>
                    <td className="cc-mono px-4 py-2.5 text-right" style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>
                      {row.interactiveContacts}
                    </td>
                    <td className="cc-mono px-4 py-2.5 text-right" style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>
                      {row.weightReadingDays}
                    </td>
                    <td className="px-4 py-2.5">
                      {row.readyCptCodes.length > 0 ? (
                        row.readyCptCodes.map((code) => <CodePill key={code} code={code} />)
                      ) : (
                        <span style={{ fontSize: 13, color: 'var(--cc-ink-soft)' }}>
                          none ready
                        </span>
                      )}
                    </td>
                    <td className="cc-mono px-4 py-2.5 text-right" style={{ fontSize: 14, fontWeight: 700, color: 'var(--cc-sky-deep)' }}>
                      ${row.estShadowDollars.toFixed(0)}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => void handleCopyNote(row.patientId)}
                        className="ml-auto flex items-center gap-1.5 whitespace-nowrap rounded-[10px] px-3 transition-colors hover:border-[var(--cc-sky-deep)]"
                        style={{
                          height: 36,
                          fontSize: 13,
                          fontWeight: 600,
                          color: copiedPatientId === row.patientId ? '#3d705b' : 'var(--cc-sky-deep)',
                          background: copiedPatientId === row.patientId ? 'var(--cc-green-bg)' : 'var(--cc-card)',
                          border: '1px solid var(--cc-line-strong)',
                          cursor: 'pointer',
                        }}
                      >
                        {copiedPatientId === row.patientId ? (
                          <>
                            <ClipboardCheck size={15} aria-hidden /> Copied
                          </>
                        ) : (
                          <>
                            <ClipboardCopy size={15} aria-hidden /> Copy note
                          </>
                        )}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
