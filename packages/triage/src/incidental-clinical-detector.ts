import { createLogger } from '../../common/src/logger';

const logger = createLogger('incidental-detector');

export type ClinicalCategory = 'falls' | 'pain' | 'breathing' | 'swelling' | 'dizziness' | 'infection' | 'mood';

interface ClinicalFinding {
  category: ClinicalCategory;
  snippet: string;
  confidence: number; // 0-1
  requiresEscalation: boolean;
}

const KEYWORDS: Record<ClinicalCategory, string[]> = {
  falls: ['fell', 'fall', 'tripped', 'slipped', 'on the floor', 'hit my head'],
  pain: ['pain', 'hurt', 'ache', 'sore', 'stinging', 'burning', 'pressure', 'discomfort'],
  breathing: ['breath', 'breathing', 'short of breath', 'winded', 'gasping', 'can\'t breathe', 'air'],
  swelling: ['swollen', 'swelling', 'puffy', 'tight', 'edema', 'shoes don\'t fit', 'rings'],
  dizziness: ['dizzy', 'lightheaded', 'spinning', 'faint', 'blacked out', 'unsteady'],
  infection: ['fever', 'hot', 'chills', 'shaking', 'pus', 'redness', 'drainage', 'oozing'],
  mood: ['sad', 'depressed', 'hopeless', 'anxious', 'worried', 'scared', 'cry', 'crying', 'lonely']
};

export class IncidentalClinicalDetector {
  
  /**
   * Scan transcript for incidental clinical findings
   */
  detectFindings(transcript: string): ClinicalFinding[] {
    const findings: ClinicalFinding[] = [];
    const lowerTranscript = transcript.toLowerCase();

    for (const [category, keywords] of Object.entries(KEYWORDS)) {
      for (const keyword of keywords) {
        if (lowerTranscript.includes(keyword)) {
          // Extract snippet context (approx 50 chars around)
          const index = lowerTranscript.indexOf(keyword);
          const start = Math.max(0, index - 25);
          const end = Math.min(transcript.length, index + keyword.length + 25);
          const snippet = transcript.substring(start, end);

          findings.push({
            category: category as ClinicalCategory,
            snippet: `...${snippet}...`,
            confidence: 0.8, // Basic keyword match confidence
            requiresEscalation: this.checkEscalationCriteria(category as ClinicalCategory, snippet)
          });
          
          // Break after first match in category to avoid dupes per category
          break; 
        }
      }
    }
    
    if (findings.length > 0) {
      logger.info('Incidental clinical findings detected', { count: findings.length, findings });
    }

    return findings;
  }

  /**
   * Determine if a finding requires immediate escalation
   */
  private checkEscalationCriteria(category: ClinicalCategory, snippet: string): boolean {
    // Simple logic: Falls and breathing issues always escalate
    // Pain escalates if 'severe' or 'chest' mentioned
    if (category === 'falls') return true;
    if (category === 'breathing') return true;
    if (category === 'dizziness') return true;
    
    if (category === 'pain') {
      const s = snippet.toLowerCase();
      if (s.includes('chest') || s.includes('severe') || s.includes('worst') || s.includes('10')) return true;
    }
    
    return false;
  }
}

export const incidentalClinicalDetector = new IncidentalClinicalDetector();

