import assert from 'node:assert/strict';
import { createLogger, getLogContext, runWithVoiceCallContext } from '../packages/common/src/logger';
import { clinicalMonitoringListener } from '../packages/triage/src/clinical-monitoring-listener';
import {
  matchDischargeSummaryToPatients,
  parseDischargeSummaryText,
} from '../apps/api/src/lib/discharge-parser';
import {
  edRosterBannerText,
  evaluateEdRosterGate,
} from '../packages/triage/src/ed-pilot/ed-roster-gate';
import { edRosterGateOutcome, readEdRosterGateSnapshotFile } from './ed-pilot/ed-roster-gate';

function runClinicalListenerAssertions() {
  const emergencyCandidate = clinicalMonitoringListener.selectEscalationCandidate(
    'I have chest pain and my heart is racing. I almost passed out.'
  );
  assert.ok(emergencyCandidate, 'expected an escalation candidate for chest pain');
  assert.equal(emergencyCandidate?.promptType, 'chest-pain-syncope');
  assert.equal(emergencyCandidate?.level, 'emergency');

  const infectionCandidate = clinicalMonitoringListener.selectEscalationCandidate(
    'I have a fever, cough, and green mucus and I feel confused.'
  );
  assert.ok(infectionCandidate, 'expected infection symptoms to trigger the listener');
  assert.equal(infectionCandidate?.promptType, 'hypoperfusion-signs');

  const infectionMatches = clinicalMonitoringListener.evaluateTranscript(
    'I have a fever, cough, and green mucus and I feel confused.'
  );
  assert.ok(
    infectionMatches.some((match) => match.promptType === 'infection-signs'),
    'expected the infection rubric to be present in the listener matches'
  );
}

function runDischargeParsingAssertions() {
  const parsed = parseDischargeSummaryText(`
Patient Name: Jordan Rivera
MRN: MRN-7782
Hospital: NewYork-Presbyterian
Discharge Date: 04/10/2026
Diagnoses:
- Heart failure with reduced ejection fraction
- COPD exacerbation
Medications:
- Furosemide 40 mg daily
- Entresto twice daily
Instructions:
- Weigh yourself every morning
- Call if shortness of breath worsens
Follow Up:
- Cardiology visit in 3 days
Attending: Dr. Morgan
  `);

  assert.equal(parsed.patientName, 'Jordan Rivera');
  assert.equal(parsed.mrn, 'MRN-7782');
  assert.ok(
    parsed.diagnoses?.some((diagnosis) => diagnosis.toLowerCase().includes('heart failure')),
    'expected heart-failure diagnosis to be extracted from discharge text'
  );
  assert.ok(parsed.medications?.some((medication) => medication.includes('Furosemide')));

  const matches = matchDischargeSummaryToPatients(parsed, [
    {
      id: 'patient-1',
      firstName: 'Jordan',
      lastName: 'Rivera',
      phone: '+17185550101',
      mrn: 'MRN-7782',
      diseasePhase: 'post-acute-followup',
      caseContext: JSON.stringify({
        diagnosis: 'HFrEF with COPD overlap',
        briefNarrative: 'Recent readmission for fluid overload.',
      }),
    },
    {
      id: 'patient-2',
      firstName: 'Jamie',
      lastName: 'Rivera',
      phone: '+17185550102',
      mrn: 'MRN-8821',
      diseasePhase: 'active-disease',
      caseContext: JSON.stringify({
        diagnosis: 'COPD',
      }),
    },
  ]);

  assert.equal(matches[0]?.patientId, 'patient-1');
  assert.ok(matches[0]?.score && matches[0].score > matches[1]?.score);
  assert.ok(matches[0]?.reasons.includes('Exact MRN match'));
}

function runVoiceLogContextAssertions() {
  assert.deepEqual(getLogContext(), {});

  runWithVoiceCallContext({ sessionId: 'session-123', callSid: 'CA123' }, () => {
    assert.deepEqual(getLogContext(), {
      channel: 'voice',
      sessionId: 'session-123',
      callSid: 'CA123',
    });

    const logger = createLogger('voice-log-test');
    const originalLog = console.log;
    let captured = '';
    console.log = (line?: unknown) => {
      captured = String(line);
    };
    try {
      logger.info('Voice call event', { event: 'started' });
    } finally {
      console.log = originalLog;
    }

    assert.match(captured, /"channel":"voice"/);
    assert.match(captured, /"sessionId":"session-123"/);
    assert.match(captured, /"callSid":"CA123"/);
    assert.match(captured, /"event":"started"/);
  });

  assert.deepEqual(getLogContext(), {});
}

/**
 * ED roster deploy gate (R1 N-03). An ED patient's alert pages only the ED
 * roster, so an organization with ED patients and an empty ED roster pages
 * nobody for an ED emergency. No database here: the rule itself is checked on
 * fixtures, and a snapshot of the deploy database (ED_ROSTER_GATE_SNAPSHOT,
 * written by `npm run ed-pilot:roster-gate -- --write-snapshot <file>`) is
 * evaluated when one is given. A failing snapshot prints a WARNING; with
 * ED_ROSTER_GATE_STRICT=true it fails the build.
 */
function runEdRosterGateChecks() {
  const failing = evaluateEdRosterGate({
    orgsWithEdPatients: [
      { organizationId: 'org-a', name: 'Org A' },
      { organizationId: 'org-b', name: 'Org B' },
    ],
    edRosterEntries: { 'org-a': 1 },
  });
  assert.equal(failing.ok, false, 'an org with ED patients and an empty ED roster must fail the gate');
  assert.deepEqual(failing.missing.map((org) => org.organizationId), ['org-b']);
  const banner = edRosterBannerText(failing.missing) ?? '';
  assert.match(banner, /^ED alerts page nobody for: Org B\./);
  assert.doesNotMatch(banner, /[\u2013\u2014]/);
  const passing = evaluateEdRosterGate({
    orgsWithEdPatients: [{ organizationId: 'org-a', name: 'Org A' }],
    edRosterEntries: { 'org-a': 2 },
  });
  assert.equal(passing.ok, true);
  assert.equal(edRosterBannerText(passing.missing), null);

  const snapshotPath = (process.env.ED_ROSTER_GATE_SNAPSHOT ?? '').trim();
  if (!snapshotPath) {
    console.log(
      'ED roster gate: no snapshot given (ED_ROSTER_GATE_SNAPSHOT). Before any ED patient is called, run `npm run ed-pilot:roster-gate` against the deploy database.'
    );
    return;
  }
  const strictEnv = (process.env.ED_ROSTER_GATE_STRICT ?? '').trim().toLowerCase();
  const strict = strictEnv === 'true' || strictEnv === '1' || strictEnv === 'yes';
  const outcome = edRosterGateOutcome(readEdRosterGateSnapshotFile(snapshotPath), strict);
  for (const line of outcome.lines) (outcome.result.ok ? console.log : console.warn)(line);
  if (outcome.exitCode !== 0) {
    throw new Error('ED roster gate failed: an organization with ED patients has an empty ED roster');
  }
}

async function main() {
  runClinicalListenerAssertions();
  runDischargeParsingAssertions();
  runVoiceLogContextAssertions();
  runEdRosterGateChecks();
  console.log('Critical deployment checks passed.');
}

main().catch((error) => {
  console.error('Critical deployment checks failed.');
  console.error(error);
  process.exit(1);
});
