/**
 * Enrollment scan: what was read from the papers (PLAN section 3.16). Owner: Agent E.
 * A card under the tray on the enrollment gate. Every string comes from
 * `lib/enrollment-scan/copy.ts`. Status is shown with tinted pills and text,
 * never with colored left strokes (CLAUDE.md brand rules).
 *
 * Shows names and phone numbers read from the papers to the staff member only;
 * nothing here logs or stores them.
 */
import { AlertCircle, Check, Eye, Phone, Users } from 'lucide-react';
import type { ScanResultSummaryProps } from '../../lib/enrollment-scan/types';
import { ENROLLMENT_SCAN_COPY as COPY, noticeText } from '../../lib/enrollment-scan/copy';

const T = {
  slate: 'var(--cc-slate)',
  gray: '#4b5563',
  line: 'var(--cc-line)',
  skyDeep: '#4E7BA6',
  coralDeep: '#D2553F',
  coralTint: '#FBE7E0',
  sage: '#4E8C73',
  sageTint: '#E5F0EA',
  sandText: '#8a5a2c',
  sandTint: '#F8EADB',
};

const HINT_TEXT = {
  edp: COPY.result.hint.ed,
  ctp: COPY.result.hint.hf,
} as const;

const DIAGNOSIS_TEXT = {
  chest_pain_normal_workup: COPY.result.hint.chest,
  abdominal_pain_normal_workup: COPY.result.hint.abdominal,
  infection_antibiotics: COPY.result.hint.infection,
} as const;

export default function ScanResultSummary({
  result,
  filledCount,
  withheld,
  onConfirmSamePatient,
  phoneUsed,
  onUsePhone,
  protocolHint,
  onUseProtocol,
  edDiagnosisHint,
  onUseEdDiagnosis,
  onViewPapers,
}: ScanResultSummaryProps) {
  const pageCount = result.pageCount;
  const viewPapers = pageCount > 0 && (
    <button type="button" onClick={onViewPapers} className="cc-btn cc-btn--sm min-h-[44px]">
      <Eye size={15} aria-hidden="true" />
      {COPY.result.viewPapers(pageCount)}
    </button>
  );

  if (withheld) {
    const pageLines = result.identity.pages
      .map((page) =>
        page.name
          ? COPY.result.mixed.pageName(page.page, page.name)
          : page.mrn
            ? COPY.result.mixed.pageMrn(page.page, page.mrn)
            : null,
      )
      .filter((line): line is string => Boolean(line));

    return (
      <section
        className="mt-4 rounded-xl border p-4"
        style={{ borderColor: T.coralTint, background: '#FFFBFA' }}
        aria-live="polite"
      >
        <div className="flex items-start gap-3">
          <span
            className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full"
            style={{ background: T.coralTint, color: T.coralDeep }}
          >
            <Users size={17} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[15px] font-semibold leading-snug" style={{ color: T.coralDeep }}>
              {COPY.result.mixed.title}
            </p>
            {pageLines.length > 0 && (
              <ul className="mt-2 space-y-0.5">
                {pageLines.map((line) => (
                  <li key={line} className="break-words text-sm" style={{ color: T.slate }}>
                    {line}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[13px] leading-snug" style={{ color: T.gray }}>
              {COPY.result.mixed.body}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button type="button" onClick={onConfirmSamePatient} className="cc-btn cc-btn--sm min-h-[44px]">
                {COPY.result.mixed.confirm}
              </button>
              {viewPapers}
            </div>
          </div>
        </div>
      </section>
    );
  }

  const usedPageCount = result.usedPages.length > 0 ? result.usedPages.length : pageCount;
  const leftOutLines = result.leftOut
    .filter((item) => item.count > 0)
    .map((item) =>
      item.reason === 'suspicious'
        ? COPY.result.leftOut.suspicious(item.count, item.section)
        : COPY.result.leftOut.notOnPages(item.count, item.section),
    );
  const noticeLines = result.notices
    .filter((notice) => notice.code !== 'mixed_papers')
    .map((notice) => noticeText(notice, { paper: result.identity.nameOnPapers }))
    .filter((line): line is string => Boolean(line));
  const phones = result.demographics.phones;
  const showPhones = phones.length > 0 && !phoneUsed;

  return (
    <section
      className="mt-4 rounded-xl border p-4"
      style={{ borderColor: '#cce3f7', background: 'var(--cc-sky-bg)' }}
      aria-live="polite"
    >
      <div className="flex items-start gap-3">
        <span
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full text-white"
          style={{ background: filledCount > 0 ? T.sage : '#B57A43' }}
        >
          {filledCount > 0 ? <Check size={16} strokeWidth={2.5} aria-hidden="true" /> : <AlertCircle size={16} aria-hidden="true" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold leading-snug" style={{ color: T.slate }}>
            {filledCount > 0 ? COPY.result.filled(filledCount, usedPageCount) : COPY.result.nothingFilled}
          </p>

          {leftOutLines.length > 0 && (
            <ul className="mt-2 space-y-0.5">
              {leftOutLines.map((line) => (
                <li key={line} className="text-[13px] leading-snug" style={{ color: T.gray }}>
                  {line}
                </li>
              ))}
              <li className="text-[13px] leading-snug" style={{ color: T.gray }}>
                {COPY.result.leftOut.closing}
              </li>
            </ul>
          )}

          {result.unparseableMedications.length > 0 && (
            <p className="mt-2 break-words text-[13px] leading-snug" style={{ color: T.sandText }}>
              {COPY.result.unparseable(result.unparseableMedications)}
            </p>
          )}

          {noticeLines.length > 0 && (
            <ul className="mt-2 space-y-0.5">
              {noticeLines.map((line) => (
                <li key={line} className="text-[13px] leading-snug" style={{ color: T.sandText }}>
                  {line}
                </li>
              ))}
            </ul>
          )}

          {result.extractionWarnings.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {result.extractionWarnings.map((warning) => (
                <li key={warning} className="text-[13px] leading-snug" style={{ color: T.sandText }}>
                  {warning}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {showPhones && (
        <div className="mt-4 rounded-xl border bg-white p-3" style={{ borderColor: T.line }}>
          <p className="flex items-center gap-2 text-sm font-semibold" style={{ color: T.slate }}>
            <Phone size={15} aria-hidden="true" color={T.skyDeep} />
            {COPY.result.phone.title}
          </p>
          <ul className="mt-2 space-y-2">
            {phones.map((phone) => (
              <li key={phone.e164} className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[15px] font-medium tabular-nums" style={{ color: T.slate }}>
                  {phone.display}
                </span>
                <button type="button" onClick={() => onUsePhone(phone)} className="cc-btn cc-btn--sm min-h-[44px]">
                  {COPY.result.phone.use}
                </button>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[13px] leading-snug" style={{ color: T.sandText }}>
            {COPY.result.phone.confirm}
          </p>
        </div>
      )}

      {(protocolHint || edDiagnosisHint) && (
        <div className="mt-4 space-y-2">
          {protocolHint && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-sm" style={{ color: T.slate }}>
                {HINT_TEXT[protocolHint.id]}
              </p>
              <button
                type="button"
                onClick={() => onUseProtocol(protocolHint.id)}
                className="cc-btn cc-btn--sm min-h-[44px]"
              >
                {COPY.result.hint.use(protocolHint.name)}
              </button>
            </div>
          )}
          {edDiagnosisHint && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-sm" style={{ color: T.slate }}>
                {DIAGNOSIS_TEXT[edDiagnosisHint.key]}
              </p>
              <button
                type="button"
                onClick={() => onUseEdDiagnosis(edDiagnosisHint.key)}
                className="cc-btn cc-btn--sm min-h-[44px]"
              >
                {COPY.result.hint.choose(edDiagnosisHint.label)}
              </button>
            </div>
          )}
        </div>
      )}

      {viewPapers && <div className="mt-4 flex flex-wrap items-center gap-2">{viewPapers}</div>}
    </section>
  );
}
