/**
 * Study assessment client (ED pilot WS-C, ED_STUDY_ASSESSMENT, off by default).
 * Mirrors apps/api/src/routes/study-assessment.ts: /status answers
 * `{ enabled }` for any signed-in user; the CSV export is for study staff.
 */
import { apiFetch } from '../api';

export const getStudyAssessmentStatus = () => apiFetch<{ enabled: boolean }>('/api/study-assessment/status');
