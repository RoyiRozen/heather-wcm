/**
 * "WCM ED study participant" checkbox on the enrollment page (ED pilot WS-C).
 * Rendered only when `studyCheckboxApplies` (switch on, ED study enrollment, not
 * wound care). The page owns the checked state; see lib/ed-study.ts.
 */
import { STUDY_CHECKBOX_HINT, STUDY_CHECKBOX_LABEL } from '../../lib/ed-study';

export function StudyParticipantCheckbox({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border p-4"
      style={{ borderColor: 'var(--cc-line-strong)', background: 'white' }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 h-5 w-5 flex-shrink-0"
        style={{ accentColor: '#4E7BA6' }}
      />
      <span className="min-w-0">
        <span className="block text-[15px] font-semibold leading-snug" style={{ color: 'var(--cc-slate)' }}>
          {STUDY_CHECKBOX_LABEL}
        </span>
        <span className="mt-0.5 block text-[13px] leading-snug" style={{ color: '#4b5563' }}>
          {STUDY_CHECKBOX_HINT}
        </span>
      </span>
    </label>
  );
}
