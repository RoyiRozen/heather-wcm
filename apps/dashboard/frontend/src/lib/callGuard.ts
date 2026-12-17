const callTimestamps = new Map<string, number>();

/**
 * Returns true if the call should be throttled (i.e. a recent call exists).
 * Records the timestamp for the patientId when not throttled.
 */
export function shouldThrottleCall(patientId: string, windowMs = 10000): boolean {
  const last = callTimestamps.get(patientId) ?? 0;
  const now = Date.now();
  if (now - last < windowMs) return true;
  callTimestamps.set(patientId, now);
  return false;
}

export function clearCallThrottle(patientId: string) {
  callTimestamps.delete(patientId);
}

export function resetAllCallThrottles() {
  callTimestamps.clear();
}
