/**
 * Tester workflow (/try): the discharge papers. Two views of the same case:
 * a short summary to skim, and the full discharge instructions laid out for a
 * phone screen (the server pins every word of it to the PDF). "Open the PDF"
 * opens the exact file the case is built from.
 */
import { AnimatePresence, motion } from 'framer-motion';
import { useState } from 'react';
import type { TesterCaseBlock, TesterCaseMedication, TesterCaseView, TesterMedicationAction } from '../../lib/tester/types';
import { C } from './palette';

const ACTION_STYLE: Record<TesterMedicationAction, { color: string; fill: string }> = {
  start: { color: C.sage, fill: C.sageTint },
  continue: { color: C.skyDeep, fill: C.skyTint },
  // Dec 16, 2026: HF papers list medicines to stop.
  stop: { color: C.coralDeep, fill: C.coralTint },
};

function ActionPill({ action, label }: { action: TesterMedicationAction; label: string }) {
  const style = ACTION_STYLE[action];
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full px-2.5 py-[3px] text-[11.5px] font-semibold"
      style={{ color: style.color, background: style.fill }}
    >
      {label}
    </span>
  );
}

function SectionLabel({ children }: { children: string }) {
  return (
    <div className="mb-2 mt-5 text-[11.5px] font-semibold uppercase tracking-[0.12em]" style={{ color: C.skyDeep }}>
      {children}
    </div>
  );
}

export function CaseSummary({ testerCase }: { testerCase: TesterCaseView }) {
  const { summary } = testerCase;
  const hf = testerCase.program === 'hf';
  return (
    <div>
      <div className="text-[15px] font-semibold" style={{ color: C.ink }}>
        {summary.headline}
      </div>

      <SectionLabel>{hf ? 'Why you were in the hospital' : 'What the tests showed'}</SectionLabel>
      <ul className="space-y-1.5">
        {summary.whatWasFound.map((item) => (
          <li key={item} className="flex gap-2.5 text-[14px] leading-[1.5]" style={{ color: C.ink }}>
            <svg className="mt-[3px] shrink-0" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.sage} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
            {item}
          </li>
        ))}
      </ul>

      <SectionLabel>Your medicines</SectionLabel>
      <ul className="space-y-2.5">
        {summary.medicineChanges.map((change) => (
          <li key={change.text}>
            <ActionPill action={change.action} label={change.label} />
            <div className="mt-1 text-[14px] leading-[1.5]" style={{ color: C.ink }}>
              {change.text}
            </div>
          </li>
        ))}
      </ul>

      {summary.homeCare?.length ? (
        <>
          <SectionLabel>At home</SectionLabel>
          <ul className="space-y-1.5">
            {summary.homeCare.map((item) => (
              <li key={item} className="text-[14px] leading-[1.5]" style={{ color: C.ink }}>
                {item}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {summary.followUps.length ? (
        <>
          <SectionLabel>Follow-up</SectionLabel>
          <ul className="space-y-1.5">
            {summary.followUps.map((item) => (
              <li key={item} className="text-[14px] leading-[1.5]" style={{ color: C.ink }}>
                {item}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {summary.warningSigns.length ? (
        <>
          <SectionLabel>When to get help</SectionLabel>
          <div className="rounded-2xl px-4 py-3" style={{ background: C.coralTint }}>
            <ul className="space-y-1.5">
              {summary.warningSigns.map((item) => (
                <li key={item} className="text-[13.5px] leading-[1.5]" style={{ color: '#7A2E1F' }}>
                  {item}
                </li>
              ))}
            </ul>
          </div>
        </>
      ) : null}
    </div>
  );
}

function MedicationRow({ medication }: { medication: TesterCaseMedication }) {
  return (
    <div className="border-t py-3 first:border-t-0" style={{ borderColor: C.line }}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[14px] font-semibold" style={{ color: C.ink }}>
          {medication.name} {medication.strength}
        </span>
        <ActionPill action={medication.action} label={medication.actionLabel} />
      </div>
      <div className="text-[12.5px]" style={{ color: C.muted }}>
        Commonly known as: {medication.commonName}
      </div>
      <div className="text-[12.5px]" style={{ color: C.muted }}>
        For: {medication.purpose}
      </div>
      <div className="mt-1 text-[13.5px] leading-[1.55]" style={{ color: C.ink }}>
        {medication.instructions}
      </div>
    </div>
  );
}

function Block({ block }: { block: TesterCaseBlock }) {
  switch (block.kind) {
    case 'heading':
      return (
        <div className="mt-5 text-[17px] font-semibold leading-snug first:mt-0" style={{ color: C.skyDeep }}>
          {block.text}
        </div>
      );
    case 'subheading':
      return (
        <div className="mt-3.5 text-[14px] font-semibold" style={{ color: C.ink }}>
          {block.text}
        </div>
      );
    case 'label':
      return (
        <div className="mt-3 text-[12px] font-medium" style={{ color: C.muted }}>
          {block.text}
        </div>
      );
    case 'paragraph':
      return (
        <p className="mt-2 break-words text-[13.5px] leading-[1.6]" style={{ color: C.ink }}>
          {block.text}
        </p>
      );
    case 'bullets':
      return (
        <ul className="mt-1.5 list-disc space-y-1 pl-5">
          {block.items.map((item) => (
            <li key={item} className="text-[13.5px] leading-[1.55]" style={{ color: C.ink }}>
              {item}
            </li>
          ))}
        </ul>
      );
    case 'checklist':
      return (
        <ul className="mt-1.5 space-y-1.5">
          {block.items.map((item) => (
            <li key={item} className="flex gap-2.5 text-[13.5px] leading-[1.55]" style={{ color: C.ink }}>
              <span className="mt-[3px] h-[14px] w-[14px] shrink-0 rounded-[3px]" style={{ boxShadow: 'inset 0 0 0 1.5px #9AA6B5' }} aria-hidden />
              {item}
            </li>
          ))}
        </ul>
      );
    case 'changes':
      return (
        <div className="mt-2">
          {block.groups
            .filter((group) => group.items.length > 0)
            .map((group) => (
              <div key={group.label} className="mt-2">
                <div className="text-[13px] font-semibold" style={{ color: C.sage }}>
                  {group.label}
                </div>
                {group.items.map((item) => (
                  <div key={item} className="text-[13.5px] font-semibold" style={{ color: C.ink }}>
                    {item}
                  </div>
                ))}
              </div>
            ))}
          <div className="mt-2 text-[13.5px] font-semibold" style={{ color: C.ink }}>
            {block.footer}
          </div>
        </div>
      );
    case 'place':
      return (
        <div className="mt-4 rounded-xl px-3.5 py-3" style={{ background: '#F4F7FB' }}>
          <div className="text-[14px] font-semibold leading-snug" style={{ color: C.coralDeep }}>
            {block.title}
          </div>
          <div className="mt-1 text-[13.5px] leading-[1.5]" style={{ color: C.ink }}>
            {block.note}
          </div>
          {block.lines.map((line) => (
            <div key={line} className="text-[12.5px] leading-[1.5]" style={{ color: C.muted }}>
              {line}
            </div>
          ))}
        </div>
      );
    case 'facts':
      return (
        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5">
          {block.items.map((item) => (
            <div key={item.label}>
              <div className="text-[12px]" style={{ color: C.muted }}>
                {item.label}
              </div>
              <div className="text-[13.5px]" style={{ color: C.ink }}>
                {item.value}
              </div>
            </div>
          ))}
        </div>
      );
    case 'medications':
      return (
        <div className="mt-2">
          <div className="mb-1 text-[14px] font-semibold" style={{ color: C.sage }}>
            {block.label}
          </div>
          {block.medications.map((medication) => (
            <MedicationRow key={medication.name} medication={medication} />
          ))}
        </div>
      );
    case 'contacts':
      return (
        <div className="mt-2 space-y-2">
          {block.groups.map((group) => (
            <div key={group.label}>
              <div className="text-[13px] font-semibold" style={{ color: C.ink }}>
                {group.label}
              </div>
              {group.items.map((item) => (
                <div key={item} className="pl-3 text-[13px] leading-[1.55]" style={{ color: C.ink }}>
                  {item}
                </div>
              ))}
            </div>
          ))}
        </div>
      );
    default:
      return null;
  }
}

export function DischargeDocument({ testerCase }: { testerCase: TesterCaseView }) {
  const pages = testerCase.document.pages;
  return (
    <div className="space-y-3">
      {pages.map((page) => (
        <div
          key={page.number}
          className="min-w-0 rounded-2xl bg-white px-4 py-4"
          style={{ boxShadow: '0 1px 2px rgba(31,42,55,0.06), 0 8px 22px -14px rgba(31,42,55,0.35)', border: `1px solid ${C.line}` }}
        >
          {page.blocks.map((block, index) => (
            <Block key={`${page.number}-${index}`} block={block} />
          ))}
          <div className="mt-4 flex justify-between gap-3 border-t pt-2 text-[10.5px]" style={{ borderColor: C.line, color: C.muted }}>
            <span>{page.footer}</span>
            <span>
              {page.number} of {pages.length}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

type PapersTab = 'summary' | 'instructions';

/** Summary / Full instructions toggle with a link to the exact PDF. */
export function PapersPanel({ testerCase, initialTab = 'summary' }: { testerCase: TesterCaseView; initialTab?: PapersTab }) {
  const [tab, setTab] = useState<PapersTab>(initialTab);

  const tabs: Array<{ id: PapersTab; label: string }> = [
    { id: 'summary', label: 'Summary' },
    { id: 'instructions', label: 'Full instructions' },
  ];

  return (
    <div className="min-w-0">
      <div className="relative grid grid-cols-2 rounded-full p-1" style={{ background: '#E9EEF5' }} role="tablist">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className="relative z-10 h-10 rounded-full text-[13.5px] font-semibold transition-colors"
            style={{ color: tab === item.id ? C.ink : C.muted }}
          >
            {tab === item.id ? (
              <motion.span
                layoutId="papers-tab"
                className="absolute inset-0 -z-10 rounded-full bg-white"
                style={{ boxShadow: '0 1px 3px rgba(31,42,55,0.16)' }}
                transition={{ type: 'spring', stiffness: 380, damping: 32 }}
              />
            ) : null}
            {item.label}
          </button>
        ))}
      </div>

      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={tab}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.22 }}
          className="mt-4"
        >
          {tab === 'summary' ? <CaseSummary testerCase={testerCase} /> : <DischargeDocument testerCase={testerCase} />}
        </motion.div>
      </AnimatePresence>

      {testerCase.pdfUrlPath ? (
        <a
          href={testerCase.pdfUrlPath}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-full text-[14px] font-semibold transition active:scale-[0.985]"
          style={{ color: C.skyDeep, background: 'rgba(255,255,255,0.8)', boxShadow: 'inset 0 0 0 1px rgba(78,123,166,0.28)' }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
            <path d="M14 3v5h5" />
          </svg>
          Open the PDF
        </a>
      ) : null}
    </div>
  );
}
