/**
 * Today's deterministic nets, bound for detectSymptomMentions as floor part (a).
 * They are reused where they live (no regex is copied): the rubric listener
 * (clinical-monitoring-listener.ts, the texts' net) and the regex safety net
 * (escalation-detector.ts, the voice listener's net). detect.ts runs them on
 * the patient's words with the checked mentions removed and keeps only
 * emergency-level hits.
 *
 * Kept out of detect.ts so the pure core never imports the detector (which
 * imports repositories); callers in apps/api and the corpus test pass these.
 */
import { clinicalMonitoringListener } from '../clinical-monitoring-listener';
import { detectAutoSafetyEscalationFromTranscript } from '../escalation-detector';
import type { NamedFloorNet } from './detect';

export const RUBRIC_FLOOR_NET: NamedFloorNet = {
  name: 'rubric',
  run: (text) => {
    const c = clinicalMonitoringListener.selectEscalationCandidate(text);
    return c ? { promptType: c.promptType, level: c.level, reason: c.reason } : null;
  },
};

export const DETECTOR_FLOOR_NET: NamedFloorNet = {
  name: 'detector',
  run: (text) => {
    const c = detectAutoSafetyEscalationFromTranscript(text);
    return c ? { promptType: c.promptType, level: c.level, reason: c.reason } : null;
  },
};

export const TODAYS_FLOOR_NETS: readonly NamedFloorNet[] = [RUBRIC_FLOOR_NET, DETECTOR_FLOOR_NET];
