/**
 * Outbound-call requests built inside the server, never from an HTTP body.
 *
 * Dec 16, 2026: the /try dial (routes/tester.ts) runs a heart failure tester
 * call on the test patient's simulated clock (`useDevPatientClock`), so a
 * weight on the Day 2 call is dated two days after the Day 0 one. The
 * outbound handler otherwise allows that clock only for developer roles; a
 * request marked here (by object identity, so no client can set it) is
 * allowed too. The tester route only ever dials its own synthetic patient.
 */
const patientClockRequests = new WeakSet<object>();

export function markPatientClockAllowed(request: object): void {
  patientClockRequests.add(request);
}

export function isPatientClockAllowed(request: object): boolean {
  return patientClockRequests.has(request);
}
