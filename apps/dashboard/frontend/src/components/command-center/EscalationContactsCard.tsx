/**
 * Caregivers & Escalation Contacts — patient profile section.
 * Lists the patient's escalation_targets (family/caregiver seats and
 * self-provided personal clinicians) and lets the care team add/remove
 * contacts inline. Severity filter shows the minimum alert level at which
 * the contact is texted; the actual SMS routing is feature-flagged
 * server-side, so this management UI is always available.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Users, Plus, X } from 'lucide-react';
import { api, type PatientEscalationTarget, CAREGIVER_RELATIONSHIP_LABELS, type CaregiverRelationship } from '../../api';
import { ActionButton } from './primitives';
import { US_PHONE_PLACEHOLDER } from '../../lib/us-phone';

type MinLevel = PatientEscalationTarget['minLevel'];
type AddableKind = 'family_seat' | 'self_provided_clinician';

/** Warm brand status pill for the severity filter — never traffic-light colors. */
const LEVEL_META: Record<MinLevel, { label: string; fg: string; bg: string }> = {
  moderate: { label: 'All alerts', fg: 'var(--cc-green)', bg: 'var(--cc-green-bg)' },
  urgent: { label: 'Urgent + emergency', fg: 'var(--cc-amber)', bg: 'var(--cc-amber-bg)' },
  emergency: { label: 'Emergency only', fg: 'var(--cc-red)', bg: 'var(--cc-red-bg)' },
};

const KIND_LABEL: Partial<Record<PatientEscalationTarget['kind'], string>> = {
  self_provided_clinician: 'Personal clinician',
  org_care_team: 'Care team',
};

function LevelPill({ level }: { level: MinLevel }) {
  const meta = LEVEL_META[level] ?? LEVEL_META.moderate;
  return (
    <span
      className="cc-mono inline-flex shrink-0 items-center rounded-full font-bold"
      style={{
        color: meta.fg,
        background: meta.bg,
        fontSize: 12,
        letterSpacing: '0.05em',
        padding: '3px 10px',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
      }}
      title="Minimum alert severity at which this contact is texted"
    >
      {meta.label}
    </span>
  );
}

const fieldStyle: React.CSSProperties = {
  border: '1px solid var(--cc-line-strong)',
  background: 'var(--cc-card)',
  color: 'var(--cc-ink)',
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="cc-eyebrow">{label}</span>
      {children}
    </label>
  );
}

export default function EscalationContactsCard({ patientId }: { patientId: string }) {
  const [targets, setTargets] = useState<PatientEscalationTarget[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [relationship, setRelationship] = useState('');
  const [kind, setKind] = useState<AddableKind>('family_seat');
  const [minLevel, setMinLevel] = useState<MinLevel>('moderate');
  // Block 11: caregiver as primary contact
  const [relationshipToPatient, setRelationshipToPatient] = useState<CaregiverRelationship | ''>('');
  const [isPrimaryContact, setIsPrimaryContact] = useState(false);
  const [consentAttested, setConsentAttested] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const load = useCallback(() => {
    let active = true;
    api
      .getEscalationTargets(patientId)
      .then((r) => {
        if (!active) return;
        setTargets(r.targets || []);
        setLoadError(null);
      })
      .catch((err) => {
        if (!active) return;
        console.error('Failed to load escalation contacts', err);
        setLoadError('Could not load contacts.');
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [patientId]);

  useEffect(() => {
    setLoading(true);
    return load();
  }, [load]);

  const resetForm = () => {
    setName('');
    setPhone('');
    setRelationship('');
    setKind('family_seat');
    setMinLevel('moderate');
    setFormError(null);
    setRelationshipToPatient('');
    setIsPrimaryContact(false);
    setConsentAttested(false);
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!phone.trim() || saving) return;
    setSaving(true);
    setFormError(null);
    try {
      if (isPrimaryContact && !consentAttested) {
        setFormError('To make this person the primary contact, confirm the patient agreed Heather may discuss their care with them.');
        setSaving(false);
        return;
      }
      await api.addEscalationTarget(patientId, {
        kind,
        name: name.trim() || undefined,
        phone: phone.trim(),
        relationship: relationship.trim() || undefined,
        minLevel,
        relationshipToPatient: relationshipToPatient || undefined,
        isPrimaryContact: kind === 'family_seat' && isPrimaryContact ? true : undefined,
        consentAttested: kind === 'family_seat' && isPrimaryContact ? consentAttested : undefined,
      });
      resetForm();
      setFormOpen(false);
      load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not add the contact.');
    } finally {
      setSaving(false);
    }
  };

  // Block 11: "Heather should call this person instead of the patient."
  const handleTogglePrimary = async (t: PatientEscalationTarget) => {
    if (togglingId) return;
    const turningOn = !t.isPrimaryContact;
    if (
      turningOn &&
      !window.confirm(
        `Heather will call ${t.name || 'this person'} instead of the patient for every check-in, and frame questions about the patient to them.\n\nConfirm the patient agreed Heather may discuss their care with ${t.name || 'this person'}.`
      )
    ) {
      return;
    }
    setTogglingId(t.id);
    try {
      await api.setEscalationTargetPrimary(patientId, t.id, {
        isPrimaryContact: turningOn,
        consentAttested: turningOn ? true : undefined,
      });
      load();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not update the primary contact.');
    } finally {
      setTogglingId(null);
    }
  };

  const handleRemove = async (target: PatientEscalationTarget) => {
    const who = target.name || target.phone;
    if (!window.confirm(`Remove ${who} from this patient's escalation contacts? They will stop receiving alert texts.`)) {
      return;
    }
    setRemovingId(target.id);
    try {
      await api.removeEscalationTarget(patientId, target.id);
      load();
    } catch (err) {
      console.error('Failed to remove escalation contact', err);
      setLoadError('Could not remove the contact. Try again.');
    } finally {
      setRemovingId(null);
    }
  };

  const activeTargets = targets
    .filter((t) => t.active)
    .sort((a, b) => a.priorityOrder - b.priorityOrder);

  return (
    <div>
      {/* Header — matches the profile page's panel idiom */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
        <Users size={16} style={{ color: 'var(--cc-coral)' }} />
        <h3 className="cc-display min-w-0 flex-1 truncate" style={{ fontSize: 16, fontWeight: 600 }}>
          Caregivers &amp; Escalation Contacts
        </h3>
        {activeTargets.length > 0 && (
          <span className="cc-mono shrink-0 text-xs" style={{ color: 'var(--cc-ink-faint)' }}>
            {activeTargets.length}
          </span>
        )}
        {!formOpen && (
          <button
            onClick={() => {
              resetForm();
              setFormOpen(true);
            }}
            className="inline-flex shrink-0 items-center gap-1 text-[13px] font-semibold hover:underline"
            style={{ color: 'var(--cc-sky-deep)' }}
          >
            <Plus size={14} /> Add contact
          </button>
        )}
      </div>
      <p className="mb-4 mt-1 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
        Caregivers get a text in addition to the care team when Heather raises an alert, filtered
        by alert severity.
      </p>

      {loading ? (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading contacts">
          <div className="cc-skel h-12 rounded-xl" />
          <div className="cc-skel h-12 rounded-xl" />
        </div>
      ) : (
        <>
          {loadError && (
            <p className="mb-2 text-[13px] font-semibold" style={{ color: 'var(--cc-red)' }}>{loadError}</p>
          )}

          {activeTargets.length ? (
            <div className="flex flex-col">
              {activeTargets.map((t) => (
                <div
                  key={t.id}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b py-3 first:pt-0 last:border-0 last:pb-0"
                  style={{ borderColor: 'var(--cc-line)' }}
                >
                  {/* Name, then relationship · phone beneath it — same two-line
                      row the appointments list uses. */}
                  <div className="min-w-0">
                    <div className="break-words text-[15px] font-semibold leading-snug" style={{ color: t.name ? 'var(--cc-ink)' : 'var(--cc-ink-soft)' }}>
                      {t.name || 'Unnamed'}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft)' }}>
                      {t.relationship && <span>{t.relationship}</span>}
                      {t.relationship && <span aria-hidden="true">·</span>}
                      <span className="cc-mono">{t.phone}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {KIND_LABEL[t.kind] && (
                      <span
                        className="inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-semibold"
                        style={{ background: 'var(--cc-sky-bg)', color: 'var(--cc-sky-deeper)' }}
                      >
                        {KIND_LABEL[t.kind]}
                      </span>
                    )}
                    {t.isPrimaryContact && (
                      <span
                        className="inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-semibold"
                        style={{ background: 'var(--cc-peach-bg, #FBE7E0)', color: '#D2553F' }}
                        title="Heather calls this person instead of the patient"
                      >
                        Heather calls them
                        {t.relationshipToPatient ? ` · ${CAREGIVER_RELATIONSHIP_LABELS[t.relationshipToPatient]}` : ''}
                      </span>
                    )}
                    <LevelPill level={t.minLevel} />
                    {t.kind === 'family_seat' && (
                      <button
                        onClick={() => void handleTogglePrimary(t)}
                        disabled={togglingId === t.id}
                        title={t.isPrimaryContact ? 'Stop calling this person instead of the patient' : 'Heather should call this person instead of the patient'}
                        aria-pressed={!!t.isPrimaryContact}
                        className="rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors hover:bg-[var(--cc-sky-bg)] disabled:opacity-50"
                        style={{ color: t.isPrimaryContact ? '#D2553F' : 'var(--cc-ink-soft)', borderColor: 'var(--cc-line-strong)' }}
                      >
                        {t.isPrimaryContact ? 'Call patient instead' : 'Call them instead'}
                      </button>
                    )}
                    <button
                      onClick={() => void handleRemove(t)}
                      disabled={removingId === t.id}
                      title="Remove contact"
                      aria-label={`Remove ${t.name || t.phone}`}
                      className="rounded-lg p-1.5 transition-colors hover:bg-[var(--cc-sky-bg)] disabled:opacity-50"
                    >
                      <X size={15} style={{ color: 'var(--cc-ink-soft)' }} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            !formOpen && (
              <p style={{ fontSize: 14, color: 'var(--cc-ink-soft)' }}>
                No caregivers or escalation contacts yet. Add a family member so they're texted
                when Heather raises an alert.
              </p>
            )
          )}

          {/* Inline add form */}
          <AnimatePresence initial={false}>
            {formOpen && (
              <motion.form
                key="add-contact"
                onSubmit={handleAdd}
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                style={{ overflow: 'hidden' }}
              >
                <div
                  className={`rounded-xl p-4 ${activeTargets.length ? 'mt-4' : ''}`}
                  style={{ background: 'var(--cc-sky-bg)', border: '1px solid rgba(167,207,242,0.55)' }}
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Name">
                      <input
                        type="text"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="e.g. Maria Alvarez"
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      />
                    </Field>
                    <Field label="Phone (required)">
                      <input
                        type="tel"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        required
                        placeholder={US_PHONE_PLACEHOLDER}
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      />
                    </Field>
                    <Field label="Relationship">
                      <input
                        type="text"
                        value={relationship}
                        onChange={(e) => setRelationship(e.target.value)}
                        placeholder="e.g. Daughter"
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      />
                    </Field>
                    <Field label="Contact type">
                      <select
                        value={kind}
                        onChange={(e) => setKind(e.target.value as AddableKind)}
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      >
                        <option value="family_seat">Caregiver / family member</option>
                        <option value="self_provided_clinician">Personal clinician</option>
                      </select>
                    </Field>
                    {kind === 'family_seat' && (
                      <Field label="Relationship to patient">
                        <select
                          value={relationshipToPatient}
                          onChange={(e) => setRelationshipToPatient(e.target.value as CaregiverRelationship | '')}
                          className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                          style={fieldStyle}
                        >
                          <option value="">Not specified</option>
                          {(Object.keys(CAREGIVER_RELATIONSHIP_LABELS) as CaregiverRelationship[]).map((k) => (
                            <option key={k} value={k}>{CAREGIVER_RELATIONSHIP_LABELS[k]}</option>
                          ))}
                        </select>
                      </Field>
                    )}
                    <Field label="Notify for">
                      <select
                        value={minLevel}
                        onChange={(e) => setMinLevel(e.target.value as MinLevel)}
                        className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                        style={fieldStyle}
                      >
                        <option value="moderate">All alerts</option>
                        <option value="urgent">Urgent + emergency</option>
                        <option value="emergency">Emergency only</option>
                      </select>
                    </Field>
                  </div>

                  {kind === 'family_seat' && (
                    <div className="mt-3 flex flex-col gap-2 rounded-xl p-3" style={{ background: 'var(--cc-card)', border: '1px solid var(--cc-line)' }}>
                      <label className="flex items-start gap-2 text-[13px] leading-snug" style={{ color: 'var(--cc-ink)' }}>
                        <input
                          type="checkbox"
                          checked={isPrimaryContact}
                          onChange={(e) => setIsPrimaryContact(e.target.checked)}
                          className="mt-[2px]"
                        />
                        <span>
                          <span className="font-semibold">Heather should call this person instead of the patient.</span>{' '}
                          Every check-in goes to them, and Heather asks about the patient in the third person ("How is your grandmother doing today?").
                        </span>
                      </label>
                      {isPrimaryContact && (
                        <label className="flex items-start gap-2 text-[13px] leading-snug" style={{ color: 'var(--cc-ink)' }}>
                          <input
                            type="checkbox"
                            checked={consentAttested}
                            onChange={(e) => setConsentAttested(e.target.checked)}
                            className="mt-[2px]"
                          />
                          <span>The patient agreed that Heather may discuss their care with this person. (Required.)</span>
                        </label>
                      )}
                    </div>
                  )}

                  {formError && (
                    <p className="mt-2.5 text-[13px] font-semibold" style={{ color: 'var(--cc-red)' }}>
                      {formError}
                    </p>
                  )}

                  <div className="mt-4 flex justify-end gap-2">
                    <ActionButton
                      variant="ghost"
                      onClick={() => {
                        setFormOpen(false);
                        resetForm();
                      }}
                    >
                      Cancel
                    </ActionButton>
                    <button
                      type="submit"
                      disabled={!phone.trim() || saving}
                      className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all hover:-translate-y-px hover:shadow-[var(--cc-shadow-md)] active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50"
                      style={{ background: 'var(--cc-sky-deep)', color: '#fff', border: '1px solid var(--cc-sky-deep)' }}
                    >
                      <Plus size={14} /> {saving ? 'Adding…' : 'Add contact'}
                    </button>
                  </div>
                </div>
              </motion.form>
            )}
          </AnimatePresence>
        </>
      )}
    </div>
  );
}
