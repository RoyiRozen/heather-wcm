/**
 * ED roster deploy gate (final clinical safety review R1 N-03).
 *
 *   npm run ed-pilot:roster-gate                      read the deploy database (read-only)
 *   npm run ed-pilot:roster-gate -- --snapshot f.json evaluate a snapshot file (no database)
 *   npm run ed-pilot:roster-gate -- --write-snapshot f.json   read the database, save the snapshot
 *   add --strict (or ED_ROSTER_GATE_STRICT=true) to exit 1 when the rule is not met
 *
 * The rule (packages/triage/src/ed-pilot/ed-roster-gate.ts): every organization
 * with ED patients has at least one person on its ED roster
 * (`on_call_clinicians:<orgId>:ed`). Otherwise its ED alerts page nobody.
 * Run it against the deploy database before any ED patient is called. The
 * snapshot holds organization ids, names and counts only (no phone numbers, no
 * patient data), so it can be handed to `scripts/test-deploy-critical.ts`
 * through ED_ROSTER_GATE_SNAPSHOT without database access in CI.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
  edRosterGateReportLines,
  evaluateEdRosterGate,
  parseEdRosterGateSnapshot,
  type EdRosterGateResult,
  type EdRosterGateSnapshot,
} from '../../packages/triage/src/ed-pilot/ed-roster-gate';

export interface EdRosterGateCliOptions {
  snapshotPath: string | null;
  writeSnapshotPath: string | null;
  strict: boolean;
}

export function parseEdRosterGateArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): EdRosterGateCliOptions {
  const valueAfter = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  };
  const strictEnv = (env.ED_ROSTER_GATE_STRICT ?? '').trim().toLowerCase();
  return {
    snapshotPath: valueAfter('--snapshot'),
    writeSnapshotPath: valueAfter('--write-snapshot'),
    strict: argv.includes('--strict') || strictEnv === 'true' || strictEnv === '1' || strictEnv === 'yes',
  };
}

/** Read and validate a snapshot file. Throws with a plain message when it is not one. */
export function readEdRosterGateSnapshotFile(path: string): EdRosterGateSnapshot {
  const snapshot = parseEdRosterGateSnapshot(JSON.parse(readFileSync(path, 'utf8')));
  if (!snapshot) throw new Error(`${path} is not an ED roster gate snapshot`);
  return snapshot;
}

/** The outcome for a snapshot: the printed lines and the exit code. */
export function edRosterGateOutcome(
  snapshot: EdRosterGateSnapshot,
  strict: boolean
): { result: EdRosterGateResult; lines: string[]; exitCode: 0 | 1 } {
  const result = evaluateEdRosterGate(snapshot);
  const lines = edRosterGateReportLines(result);
  return { result, lines, exitCode: !result.ok && strict ? 1 : 0 };
}

async function main(): Promise<void> {
  const options = parseEdRosterGateArgs(process.argv.slice(2));
  let snapshot: EdRosterGateSnapshot;
  if (options.snapshotPath) {
    snapshot = readEdRosterGateSnapshotFile(options.snapshotPath);
  } else {
    // Read-only: the org list, each org's name and ED roster size.
    const { loadEdRosterGateSnapshot } = await import('../../packages/triage/src/ed-pilot/ed-roster-check');
    snapshot = await loadEdRosterGateSnapshot();
  }
  if (options.writeSnapshotPath) {
    writeFileSync(options.writeSnapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(`ED roster gate: snapshot written to ${options.writeSnapshotPath}`);
  }
  const outcome = edRosterGateOutcome(snapshot, options.strict);
  for (const line of outcome.lines) (outcome.result.ok ? console.log : console.warn)(line);
  process.exit(outcome.exitCode);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('ED roster gate: could not check.', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
