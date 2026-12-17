/**
 * The simulated-time bar's message after it runs due contacts (Nov 11, 2026).
 * It used to say "Fired 2 of 2 due calls" when it had sent one call and one
 * text (the enrollment heads-up), which read as two phone calls.
 */
export interface SimTickResult {
  success: boolean;
  message: string;
  channel?: string | null;
}

function kindCounts(results: SimTickResult[]): string {
  let calls = 0;
  let texts = 0;
  let other = 0;
  for (const r of results) {
    if (r.channel === 'call' || r.channel === 'voice') calls++;
    else if (r.channel === 'sms') texts++;
    else other++;
  }
  const parts = [
    calls ? `${calls} call${calls === 1 ? '' : 's'}` : '',
    texts ? `${texts} text${texts === 1 ? '' : 's'}` : '',
    other ? `${other} other` : '',
  ].filter(Boolean);
  return parts.join(', ');
}

/** "Ran 2 of 2: 1 call, 1 text." plus what was skipped and why. */
export function describeSimTick(res: { dueCount: number; executed: number; results: SimTickResult[] }): string {
  const ran = res.results.filter((r) => r.success);
  const failed = res.results.filter((r) => !r.success);
  const what = kindCounts(ran);
  let out = `Ran ${res.executed} of ${res.dueCount}${what ? `: ${what}` : ''}.`;
  if (failed.length) {
    out += ` ${failed.length} skipped (${kindCounts(failed)}): ${failed.map((f) => f.message).join('; ')}`;
  }
  return out;
}
