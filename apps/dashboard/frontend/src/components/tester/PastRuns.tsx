/**
 * Tester workflow (/try): "Your runs" (Dec 7, 2026). Every run this tester
 * opened (same number and first name), newest first: which case, when, how far
 * it got and the stars they gave each call, so they can see which scenarios
 * they already tested and pick a new one. Shown where a case is picked.
 */
import { useEffect, useState } from 'react';
import { testerApi } from '../../lib/tester/api';
import type { TesterRunSummary } from '../../lib/tester/types';
import { C } from './palette';
import { Card } from './ui';

/** This tester's runs; reloads when the run or its stage changes. Null while loading or if the read failed. */
export function useTesterRuns(sessionId: string | null, stage: string | null): TesterRunSummary[] | null {
  const [runs, setRuns] = useState<TesterRunSummary[] | null>(null);
  useEffect(() => {
    if (!sessionId) return undefined;
    let alive = true;
    testerApi
      .runs()
      .then((next) => {
        if (alive) setRuns(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sessionId, stage]);
  return runs;
}

/** The case keys this tester already played (a call reached them). */
export function testedCaseKeys(runs: TesterRunSummary[] | null): string[] {
  return [...new Set((runs ?? []).filter((run) => run.tested).map((run) => run.caseKey))];
}

function progressTone(run: TesterRunSummary): { color: string; fill: string } {
  if (run.stage === 'done') return { color: C.sage, fill: C.sageTint };
  if (run.stage === 'case') return { color: C.muted, fill: '#EEF1F5' };
  return { color: C.sand, fill: C.sandTint };
}

function CallChip({ label, call }: { label: string; call: TesterRunSummary['calls']['teach_back'] }) {
  return (
    <span
      className="rounded-full px-2 py-[2px] text-[11.5px] font-medium"
      style={{ background: call.finished ? C.skyTint : '#F3F5F8', color: call.finished ? '#2F5E8C' : C.muted }}
    >
      {label}
      {call.finished ? (call.overall ? ` · ${call.overall}★` : ' · done') : ' · not yet'}
    </span>
  );
}

export function PastRuns({ runs, title = 'Your runs' }: { runs: TesterRunSummary[] | null; title?: string }) {
  if (!runs || runs.length === 0) return null;
  // Only the run in progress, and nothing tested yet: nothing to look back on.
  if (runs.length === 1 && runs[0].isCurrent && !runs[0].tested) return null;
  return (
    <Card className="mt-4 text-left">
      <div className="mb-1 text-[15px] font-semibold" style={{ color: C.ink }}>
        {title}
      </div>
      <div className="mb-3 text-[13px] leading-[1.55]" style={{ color: C.muted }}>
        The cases you have played on this number, newest first.
      </div>
      <ul className="space-y-2">
        {runs.map((run) => {
          const tone = progressTone(run);
          return (
            <li key={run.id} className="rounded-2xl px-3.5 py-2.5" style={{ background: '#F7F9FC', boxShadow: `inset 0 0 0 1px ${run.isCurrent ? C.sky : C.line}` }}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[14px] font-semibold leading-snug" style={{ color: C.ink }}>
                    {run.conditionLabel}
                  </div>
                  <div className="text-[12.5px]" style={{ color: C.body }}>
                    {run.program === 'hf' ? 'Heart failure' : `${run.qualityLabel.replace(/ quality$/, '')} papers`} ·{' '}
                    {new Date(run.startedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  {run.isCurrent ? (
                    <span className="rounded-full px-2 py-[2px] text-[11px] font-semibold" style={{ background: C.skyTint, color: C.skyDeep }}>
                      This run
                    </span>
                  ) : null}
                  <span className="rounded-full px-2 py-[2px] text-[11px] font-semibold" style={{ background: tone.fill, color: tone.color }}>
                    {run.progress}
                  </span>
                </div>
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <CallChip label="Call 1" call={run.calls.teach_back} />
                <CallChip label="Call 2" call={run.calls.follow_up} />
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
