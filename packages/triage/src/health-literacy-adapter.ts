import { HEALTH_LITERACY_LEVELS } from '../../models/src/language-guidelines';

export type HealthLiteracyLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export class HealthLiteracyAdapter {
  
  /**
   * Detect health literacy level from patient responses (simplified heuristic)
   * In a real system, this would use an LLM classifier.
   */
  detectLevel(transcript: string): HealthLiteracyLevel {
    const wordCount = transcript.split(/\s+/).length;
    const avgWordLength = transcript.split(/\s+/).reduce((sum, w) => sum + w.length, 0) / wordCount;
    
    // Very basic heuristic: longer words and sentences -> higher literacy
    if (avgWordLength > 5.5 && wordCount > 20) return 'HIGH';
    if (avgWordLength < 4.0) return 'LOW';
    return 'MEDIUM';
  }

  /**
   * Get style instructions for a given level
   */
  getStyleInstructions(level: HealthLiteracyLevel): string {
    return HEALTH_LITERACY_LEVELS[level].rules;
  }

  /**
   * Adapt a system prompt for the patient's health literacy level
   */
  adaptPrompt(basePrompt: string, level: HealthLiteracyLevel): string {
    const styleGuide = this.getStyleInstructions(level);
    return `${basePrompt}\n\n=== COMMUNICATION STYLE ADJUSTMENT (${level} LITERACY) ===\n${styleGuide}`;
  }
}

export const healthLiteracyAdapter = new HealthLiteracyAdapter();

