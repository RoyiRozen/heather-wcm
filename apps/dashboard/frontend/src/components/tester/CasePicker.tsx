/**
 * Tester workflow (/try): pick the case to play (Dec 2, 2026). Five
 * conditions, each with High / Average / Poor quality discharge papers. Used on
 * the sign-up screen and when starting a new run.
 *
 * Dec 16, 2026: first the kind of patient: leaving the ED, or heart failure
 * (home from the hospital). Heart failure cases have no quality choice.
 */
import { useEffect, useState } from 'react';
import { testerApi } from '../../lib/tester/api';
import { initialPickerChoice, joinCaseKey, pickerCaseKey } from '../../lib/tester/cases';
import type { TesterCaseOptions } from '../../lib/tester/types';
import { C } from './palette';

let cached: Promise<TesterCaseOptions | null> | null = null;

/** The cases the server offers (read once per page load). Null while loading or if the read failed. */
export function useTesterCaseOptions(code = ''): TesterCaseOptions | null {
  const [options, setOptions] = useState<TesterCaseOptions | null>(null);
  useEffect(() => {
    let alive = true;
    if (!cached) {
      cached = testerApi
        .config(code)
        .then((config) => config.cases ?? null)
        .catch(() => {
          cached = null;
          return null;
        });
    }
    void cached.then((value) => {
      if (alive) setOptions(value);
    });
    return () => {
      alive = false;
    };
  }, [code]);
  return options;
}

function Choice({ selected, onClick, children, note }: { selected: boolean; onClick: () => void; children: string; note?: string }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className="min-h-11 rounded-2xl px-3 py-2 text-[14px] font-medium leading-snug transition active:scale-[0.97]"
      style={{
        background: selected ? C.skyTint : '#FFFFFF',
        color: selected ? '#2F5E8C' : C.body,
        boxShadow: selected ? `inset 0 0 0 2px ${C.skyDeep}` : `inset 0 0 0 1px ${C.line}`,
      }}
    >
      {children}
      {note ? (
        <span className="mt-0.5 block text-[11.5px] font-medium" style={{ color: C.sage }}>
          {note}
        </span>
      ) : null}
    </button>
  );
}

/** Two rows of choices; calls onChange with the case key on every pick (and once on first show). */
export function CasePicker({
  options,
  value,
  onChange,
  tested = [],
}: {
  options: TesterCaseOptions;
  value: string | null;
  onChange: (caseKey: string) => void;
  /** Dec 7, 2026: case keys this tester already played, marked "Tested". */
  tested?: string[];
}) {
  const testedSet = new Set(tested);
  const testedQualities = (condition: string) =>
    options.qualities.filter((quality) => testedSet.has(joinCaseKey(condition, quality.key))).map((quality) => quality.label.replace(/ quality$/, ''));
  const [choice, setChoice] = useState(() => initialPickerChoice(value, options));
  const hfCases = options.hfCases ?? [];
  useEffect(() => {
    onChange(pickerCaseKey(choice));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choice.program, choice.condition, choice.quality, choice.hfCase]);

  return (
    <div className="space-y-3">
      {hfCases.length ? (
        <div>
          <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
            Which kind of patient?
          </span>
          <div className="grid grid-cols-2 gap-2">
            <Choice selected={choice.program === 'ed'} onClick={() => setChoice({ ...choice, program: 'ed' })}>
              Leaving the ED
            </Choice>
            <Choice selected={choice.program === 'hf'} onClick={() => setChoice({ ...choice, program: 'hf' })}>
              Heart failure
            </Choice>
          </div>
        </div>
      ) : null}
      {choice.program === 'hf' ? (
        <div>
          <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
            Which patient?
          </span>
          <div className="grid grid-cols-1 gap-2">
            {hfCases.map((hf) => (
              <Choice
                key={hf.key}
                selected={choice.hfCase === hf.key}
                onClick={() => setChoice({ ...choice, hfCase: hf.key })}
                note={testedSet.has(hf.key) ? 'Tested' : undefined}
              >
                {hf.label}
              </Choice>
            ))}
          </div>
          <p className="mt-2 text-[12.5px] leading-[1.5]" style={{ color: C.body }}>
            {hfCases.find((hf) => hf.key === choice.hfCase)?.detail ?? ''} Two calls: the day they get home, and two days later.
          </p>
        </div>
      ) : (
        <>
          <div>
            <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
              What brought your patient to the ED?
            </span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {options.conditions.map((condition) => (
                <Choice
                  key={condition.key}
                  selected={choice.condition === condition.key}
                  onClick={() => setChoice({ ...choice, condition: condition.key })}
                  note={testedQualities(condition.key).length ? `Tested: ${testedQualities(condition.key).join(', ')}` : undefined}
                >
                  {condition.label}
                </Choice>
              ))}
            </div>
          </div>
          <div>
            <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
              How good are the discharge papers?
            </span>
            <div className="grid grid-cols-3 gap-2">
              {options.qualities.map((quality) => (
                <Choice
                  key={quality.key}
                  selected={choice.quality === quality.key}
                  onClick={() => setChoice({ ...choice, quality: quality.key })}
                  note={testedSet.has(joinCaseKey(choice.condition, quality.key)) ? 'Tested' : undefined}
                >
                  {quality.label.replace(/ quality$/, '')}
                </Choice>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
