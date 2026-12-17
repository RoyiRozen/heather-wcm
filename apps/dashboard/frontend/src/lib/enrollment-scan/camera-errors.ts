/**
 * Enrollment scan: which camera error panel to show (PLAN section 3.15).
 * Pure; the kind names match `ENROLLMENT_SCAN_COPY.camera.error`.
 */

export type CameraErrorKind = 'insecure' | 'unsupported' | 'denied' | 'not_found' | 'in_use' | 'failed';

/** DOMException names (and a few older Chrome and Firefox aliases) to panel kinds. */
const BY_NAME: Record<string, CameraErrorKind> = {
  NotAllowedError: 'denied',
  SecurityError: 'denied',
  PermissionDeniedError: 'denied',
  NotFoundError: 'not_found',
  DevicesNotFoundError: 'not_found',
  OverconstrainedError: 'not_found',
  ConstraintNotSatisfiedError: 'not_found',
  NotReadableError: 'in_use',
  TrackStartError: 'in_use',
  AbortError: 'in_use',
};

function errorName(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
}

/**
 * The panel for a camera start failure. `secure` is `window.isSecureContext`;
 * `hasMediaDevices` is whether `navigator.mediaDevices.getUserMedia` exists.
 * An `OverconstrainedError` reaches here only after the plain retry failed too.
 */
export function cameraErrorKind(
  error: unknown,
  ctx: { secure: boolean; hasMediaDevices: boolean }
): CameraErrorKind {
  if (!ctx.secure) return 'insecure';
  if (!ctx.hasMediaDevices) return 'unsupported';
  const name = errorName(error);
  if (name && Object.prototype.hasOwnProperty.call(BY_NAME, name)) return BY_NAME[name];
  return 'failed';
}

/** Whether the panel offers "Use phone camera app" (not when the device has no camera). */
export function offersPhoneCameraApp(kind: CameraErrorKind): boolean {
  return kind !== 'not_found';
}
