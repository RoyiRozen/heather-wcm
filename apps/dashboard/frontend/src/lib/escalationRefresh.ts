/** Fired after demo patient history reset so queue/notification UIs re-fetch escalations. */
export const ESCALATIONS_CHANGED_EVENT = 'medcomm:escalations-changed';

export function dispatchEscalationsChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(ESCALATIONS_CHANGED_EVENT));
}
