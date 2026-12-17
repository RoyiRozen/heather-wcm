/**
 * Enrollment: "Needs your input". The fields Heather answers from on the call
 * that the discharge papers did not fill, each with its own input so the nurse
 * can type it in under the scan result. Edits write straight into the form.
 * The list itself is fixed when the papers are read (see missing-heather-fields).
 */
import { Check } from 'lucide-react';
import {
  HEATHER_FIELDS,
  isBlankValue,
  type HeatherFieldKey,
} from '../../lib/missing-heather-fields';

const T = {
  slate: 'var(--cc-slate)',
  gray: '#4b5563',
  sandText: '#8a5a2c',
  sandTint: '#F8EADB',
  sage: '#4E8C73',
};

const inputClass =
  'w-full min-h-[44px] rounded-xl border border-[var(--cc-line-strong)] bg-white px-3.5 py-2.5 text-[15px] leading-snug text-[var(--cc-slate)] placeholder:text-[#8a929c] transition-shadow focus:border-[var(--cc-sky-deep)] focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]';

export default function MissingFieldsBox({
  fieldKeys,
  values,
  onChange,
}: {
  /** The fields that were blank when the papers were read. */
  fieldKeys: readonly HeatherFieldKey[];
  values: Record<HeatherFieldKey, string>;
  onChange: (key: HeatherFieldKey, value: string) => void;
}) {
  const fields = HEATHER_FIELDS.filter((f) => fieldKeys.includes(f.key));
  if (fields.length === 0) return null;
  const stillBlank = fields.filter((f) => isBlankValue(values[f.key])).length;

  return (
    <section
      className="mt-3 rounded-xl border px-4 py-3"
      style={{ borderColor: '#ecd3b8', background: T.sandTint }}
      aria-label="Needs your input"
    >
      <p className="text-sm font-semibold" style={{ color: T.slate }}>
        Needs your input
      </p>
      <p className="mt-0.5 text-[13px] leading-snug" style={{ color: T.gray }}>
        {fields.length === 1 ? 'This was' : 'These were'} not found on the papers. Heather answers only from what
        is recorded, so fill in what you can.{' '}
        {stillBlank === 0
          ? 'All filled.'
          : `${stillBlank} still blank. Anything left blank she will say she doesn't have.`}
      </p>

      <div className="mt-3 space-y-3">
        {fields.map((field) => {
          const value = values[field.key] ?? '';
          const filled = !isBlankValue(value);
          const id = `missing-${field.key}`;
          return (
            <div key={field.key}>
              <div className="flex items-center gap-2">
                <label htmlFor={id} className="text-[14px] font-medium" style={{ color: T.slate }}>
                  {field.label}
                </label>
                {filled && (
                  <span className="inline-flex items-center gap-1 text-[13px]" style={{ color: T.sage }}>
                    <Check size={13} strokeWidth={3} aria-hidden="true" />
                    Filled
                  </span>
                )}
              </div>
              {field.kind === 'lines' ? (
                <textarea
                  id={id}
                  rows={2}
                  value={value}
                  placeholder={field.placeholder}
                  onChange={(e) => onChange(field.key, e.target.value)}
                  className={`${inputClass} mt-1`}
                />
              ) : (
                <input
                  id={id}
                  type="text"
                  value={value}
                  placeholder={field.placeholder}
                  onChange={(e) => onChange(field.key, e.target.value)}
                  className={`${inputClass} mt-1`}
                />
              )}
              <p className="mt-1 text-[13px] leading-snug" style={{ color: T.gray }}>
                {field.hint}
              </p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
