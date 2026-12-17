/**
 * Discharge document — patient profile card (ED session P1-2).
 *
 * Nadine: "how can i view the discharge doc or know like their clinical course
 * in the ED?" The document was stored on upload but never shown. This card
 * reads it back: what happened in the ED and the diagnosis, the medicines, the
 * follow-up, the return precautions, and the original text (collapsed).
 *
 * Self-hiding: renders nothing while loading, on an error, or when no document
 * is on file. Every missing value reads "Not recorded" — nothing is inferred
 * (CLAUDE.md "Patient data"). Status reads through pills, never a colored
 * left stroke.
 *
 * Paper facts (PAPER_FACTS, read-only): when a checked read of the papers is on
 * file, each medicine gains its other names, signer and last dose given, the
 * papers' extra medicines join the list with their own pill, follow-ups gain a
 * Visit or Referral pill (and their phone when the row has none; with no
 * follow-ups in the parse, the paper follow-ups are the list), and three
 * sections follow: Pick up medicines, Where to get help, Other contacts. A
 * section with nothing in it is not shown.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { ChevronRight, FileText, Pencil } from 'lucide-react';
import { api, type DischargeDocument, type DischargeDocumentMedication } from '../../api';
import {
  CHANGE_LABEL,
  CHANGE_TONE,
  FOLLOW_UP_KIND_LABEL,
  FOLLOW_UP_KIND_TONE,
  NOT_RECORDED,
  followUpRows,
  formatUploadedAt,
  medicationDirections,
  medicineRows,
  originalTextLabel,
  paperFactsSections,
  referralContacts,
  shouldShowDischargeDocument,
  type PaperFollowUpKind,
} from '../../lib/command-center/dischargeDocument';
import { CardHeader } from './primitives';

export function Section({ label, children, first }: { label: string; children: ReactNode; first?: boolean }) {
  return (
    <div className={first ? '' : 'mt-4 border-t pt-4'} style={{ borderColor: 'var(--cc-line)' }}>
      <div className="cc-eyebrow mb-1.5">{label}</div>
      {children}
    </div>
  );
}

export function Missing() {
  return (
    <p className="text-sm leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
      {NOT_RECORDED}
    </p>
  );
}

export function BulletList({ items, bullet }: { items: string[]; bullet: string }) {
  if (items.length === 0) return <Missing />;
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item, index) => (
        <li
          key={`${item}-${index}`}
          className="flex gap-2 break-words text-sm leading-snug"
          style={{ color: 'var(--cc-ink)' }}
        >
          <span aria-hidden="true" style={{ color: bullet }}>
            •
          </span>
          <span className="min-w-0">{item}</span>
        </li>
      ))}
    </ul>
  );
}

function ChangePill({ change }: { change: NonNullable<DischargeDocumentMedication['change']> }) {
  const tone = CHANGE_TONE[change];
  return (
    <span
      className="cc-mono inline-flex shrink-0 items-center rounded-full font-bold"
      style={{
        color: tone.color,
        background: tone.bg,
        fontSize: 12,
        letterSpacing: '0.05em',
        padding: '2px 9px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
    >
      {CHANGE_LABEL[change]}
    </span>
  );
}

function KindPill({ kind }: { kind: PaperFollowUpKind }) {
  const tone = FOLLOW_UP_KIND_TONE[kind];
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full font-semibold"
      style={{ color: tone.color, background: tone.bg, fontSize: 12, padding: '2px 9px', whiteSpace: 'nowrap' }}
    >
      {FOLLOW_UP_KIND_LABEL[kind]}
    </span>
  );
}

function MedicineList({ doc }: { doc: DischargeDocument }) {
  const { otherMedicationLines } = doc.parsed;
  const rows = medicineRows(doc);
  if (rows.length === 0 && otherMedicationLines.length === 0) return <Missing />;
  return (
    <>
      {rows.length > 0 && (
        <div className="flex flex-col">
          {rows.map(({ med, detail }, index) => (
            <div
              key={`${med.name}-${index}`}
              className="flex items-start justify-between gap-3 border-b py-2.5 first:pt-0 last:border-0 last:pb-0"
              style={{ borderColor: 'var(--cc-line)' }}
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="break-words text-[15px] font-semibold leading-snug" style={{ color: 'var(--cc-ink)' }}>
                    {med.name}
                  </span>
                  <span className="cc-mono text-sm font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                    {med.dose}
                  </span>
                </div>
                <div className="mt-0.5 break-words text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
                  {medicationDirections(med)}
                </div>
                {detail && (
                  <div className="mt-0.5 break-words text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
                    {detail}
                  </div>
                )}
              </div>
              {med.change && <ChangePill change={med.change} />}
            </div>
          ))}
        </div>
      )}
      {otherMedicationLines.length > 0 && (
        <div className={rows.length > 0 ? 'mt-3' : ''}>
          <p className="mb-1 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
            Also in the medicine list, as written:
          </p>
          <BulletList items={otherMedicationLines} bullet="var(--cc-ink-faint)" />
        </div>
      )}
    </>
  );
}

function FollowUpList({ doc }: { doc: DischargeDocument }) {
  // With no follow-ups in the parse, the paper follow-ups (if any) are the list.
  const rows = followUpRows(doc);
  if (rows.length === 0) return <Missing />;
  return (
    <ul className="flex flex-col gap-2">
      {rows.map(({ lines, kind }, index) => {
        const { title, detail } = lines;
        return (
          <li key={`${title}-${index}`} className="flex min-w-0 items-start justify-between gap-3 text-sm leading-snug">
            <div className="min-w-0 break-words">
              <div style={{ color: 'var(--cc-ink)' }}>{title}</div>
              {detail && (
                <div className="mt-0.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                  {detail}
                </div>
              )}
            </div>
            {kind && <KindPill kind={kind} />}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Referrals: the contact directory — who to reach and the right number, from
 * the discharge document. Referrals and follow-up visits, the facility help
 * lines (the ED, the questions number), and other named contacts, all in one
 * list. Not shown when the document names no contact.
 */
function ReferralsSection({ doc }: { doc: DischargeDocument }) {
  const rows = referralContacts(doc);
  if (rows.length === 0) return null;
  return (
    <Section label="Referrals">
      <ul className="flex flex-col gap-2">
        {rows.map((row, index) => {
          const sub = [row.role, row.detail].filter(Boolean).join(' · ');
          return (
            <li
              key={`${row.name}-${index}`}
              className="flex min-w-0 items-start justify-between gap-3 text-sm leading-snug"
            >
              <div className="min-w-0 break-words">
                <div style={{ color: 'var(--cc-ink)' }}>{row.name}</div>
                {sub && (
                  <div className="mt-0.5 text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                    {sub}
                  </div>
                )}
              </div>
              {row.phone && (
                <span
                  className="cc-mono whitespace-nowrap text-[13px] font-medium"
                  style={{ color: 'var(--cc-ink-soft)' }}
                >
                  {row.phone}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** Pick up medicines (the help and other contacts now live in Referrals). */
function PaperFactsSections({ doc }: { doc: DischargeDocument }) {
  return (
    <>
      {paperFactsSections(doc)
        .filter((section) => section.key === 'pickUp')
        .map((section) => (
        <Section key={section.key} label={section.label}>
          <ul className="flex flex-col gap-1.5">
            {section.items.map((item, index) => (
              <li
                key={`${item.primary}-${index}`}
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 break-words text-sm leading-snug"
              >
                <span className="min-w-0" style={{ color: 'var(--cc-ink)' }}>
                  {item.primary}
                </span>
                {item.phone && (
                  <span className="cc-mono text-[13px] font-medium" style={{ color: 'var(--cc-ink-soft)' }}>
                    {item.phone}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      ))}
    </>
  );
}

/** What the care team changed on the profile (Nov 6, 2026); shown beside the papers' version. */
export interface DischargeCareTeamEdits {
  diagnosis?: string;
  followUp?: string;
  warningSigns?: string[];
}

/** "Changed by care team" under a section whose papers' value an edit replaced. */
function EditedNote({ children }: { children: ReactNode }) {
  return (
    <div
      className="mt-2 rounded-lg px-3 py-2 text-[13px] leading-snug"
      style={{ background: 'var(--cc-sky-bg)', border: '1px solid rgba(167,207,242,0.55)', color: 'var(--cc-ink)' }}
    >
      <span className="font-semibold" style={{ color: 'var(--cc-sky-deeper)' }}>
        Changed by care team.{' '}
      </span>
      Heather uses this: {children}
    </div>
  );
}

export default function DischargeDocumentCard({
  patientId,
  careTeamEdits,
  onEdit,
}: {
  patientId: string;
  careTeamEdits?: DischargeCareTeamEdits;
  onEdit?: () => void;
}) {
  const [doc, setDoc] = useState<DischargeDocument | null>(null);

  useEffect(() => {
    let active = true;
    setDoc(null);
    api
      .getPatientDischargeDocument(patientId)
      .then((result) => {
        if (active) setDoc(result);
      })
      .catch(() => {
        // Self-hiding: a failed read shows nothing rather than a broken card.
        if (active) setDoc(null);
      });
    return () => {
      active = false;
    };
  }, [patientId]);

  if (!shouldShowDischargeDocument(doc)) return null;
  // Keyed by patient so "Original text" starts collapsed on every profile.
  return <DischargeDocumentContent key={patientId} doc={doc} careTeamEdits={careTeamEdits} onEdit={onEdit} />;
}

/** The card itself, for a document already loaded. */
export function DischargeDocumentContent({
  doc,
  careTeamEdits,
  onEdit,
}: {
  doc: DischargeDocument;
  careTeamEdits?: DischargeCareTeamEdits;
  onEdit?: () => void;
}) {
  const [showOriginal, setShowOriginal] = useState(false);
  const { parsed } = doc;
  const uploaded = formatUploadedAt(doc.uploadedAt);

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="cc-card p-5 sm:p-6"
      id="discharge-document"
    >
      <CardHeader
        icon={<FileText size={16} style={{ color: 'var(--cc-sky-deep)' }} />}
        title="Discharge document"
        action={
          uploaded || onEdit ? (
            <span className="inline-flex items-center gap-3">
              {uploaded && (
                <span className="cc-mono text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
                  {uploaded}
                </span>
              )}
              {onEdit && (
                <button
                  type="button"
                  onClick={onEdit}
                  className="inline-flex items-center gap-1 text-[13px] font-semibold hover:underline"
                  style={{ color: 'var(--cc-sky-deep)' }}
                >
                  <Pencil size={13} /> Edit
                </button>
              )}
            </span>
          ) : undefined
        }
      />
      <p className="mt-1 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
        A copy of the discharge papers as written. Changes the care team makes show under each section.
      </p>

      <div className="mt-4 grid grid-cols-1 items-start gap-x-8 sm:grid-cols-2">
        <div>
          <Section label="What happened in the ED" first>
            {parsed.workupSummary ? (
              <p className="whitespace-pre-line break-words text-sm leading-relaxed" style={{ color: 'var(--cc-ink)' }}>
                {parsed.workupSummary}
              </p>
            ) : (
              <Missing />
            )}
          </Section>
          <Section label="Diagnosis">
            <BulletList items={parsed.diagnoses} bullet="var(--cc-sky-deep)" />
            {careTeamEdits?.diagnosis && <EditedNote>{careTeamEdits.diagnosis}</EditedNote>}
          </Section>
          <Section label="Return precautions">
            <BulletList items={parsed.warningSymptoms} bullet="var(--cc-red)" />
            {careTeamEdits?.warningSigns && careTeamEdits.warningSigns.length > 0 && (
              <EditedNote>{careTeamEdits.warningSigns.join('; ')}</EditedNote>
            )}
          </Section>
        </div>
        <div className="mt-4 border-t pt-4 sm:mt-0 sm:border-t-0 sm:pt-0" style={{ borderColor: 'var(--cc-line)' }}>
          <Section label="Medicines" first>
            <MedicineList doc={doc} />
            <p className="mt-2 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
              Heather uses the Medications card, where medicines can be added, changed or stopped.
            </p>
          </Section>
          <PaperFactsSections doc={doc} />
        </div>
      </div>

      {/* Follow-up and Referrals are their own sub-sections of the discharge
          document, full width below the grid, not nested under Medicines. */}
      <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
        <Section label="Follow-up" first>
          <FollowUpList doc={doc} />
          {careTeamEdits?.followUp && <EditedNote>{careTeamEdits.followUp}</EditedNote>}
        </Section>
        <ReferralsSection doc={doc} />
      </div>

      <div className="mt-5 border-t pt-4" style={{ borderColor: 'var(--cc-line)' }}>
        {doc.rawText ? (
          <>
            <button
              type="button"
              onClick={() => setShowOriginal((open) => !open)}
              aria-expanded={showOriginal}
              className="inline-flex items-center gap-1.5 text-[13px] font-semibold hover:underline"
              style={{ color: 'var(--cc-sky-deep)' }}
            >
              <ChevronRight
                size={15}
                aria-hidden="true"
                style={{ transform: showOriginal ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.2s ease' }}
              />
              {showOriginal ? `Hide ${originalTextLabel(doc).toLowerCase()}` : originalTextLabel(doc)}
            </button>
            {showOriginal && (
              <div
                className="mt-3 break-words text-[13px] leading-relaxed"
                style={{
                  whiteSpace: 'pre-wrap',
                  color: 'var(--cc-ink)',
                  background: 'var(--cc-paper)',
                  border: '1px solid var(--cc-line)',
                  borderRadius: 'var(--cc-radius-sm)',
                  padding: 14,
                  maxHeight: 420,
                  overflowY: 'auto',
                }}
              >
                {doc.rawText}
              </div>
            )}
          </>
        ) : (
          <p className="text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
            Original text: {NOT_RECORDED}
          </p>
        )}
      </div>
    </motion.div>
  );
}
