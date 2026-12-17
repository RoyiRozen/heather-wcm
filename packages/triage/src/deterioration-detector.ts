
export interface DeteriorationMetrics {
  averageResponseLatencyMs: number;
  pausesCount: number;
  sentimentScore: number; // -1 to 1
  sentenceLength: number;
}

export interface DeteriorationAlert {
  type: 'cognitive_decline' | 'respiratory_distress' | 'depression' | 'none';
  confidence: number;
  reason: string;
}

export class DeteriorationDetector {
  private baselineMetrics: Map<string, DeteriorationMetrics> = new Map();

  /**
   * Update baseline metrics for a patient (call this after successful healthy interactions)
   */
  updateBaseline(patientId: string, metrics: DeteriorationMetrics) {
    this.baselineMetrics.set(patientId, metrics);
  }

  /**
   * Analyze current interaction metrics against baseline for deterioration signs
   */
  detectDeterioration(patientId: string, currentMetrics: DeteriorationMetrics): DeteriorationAlert {
    const baseline = this.baselineMetrics.get(patientId);
    
    if (!baseline) {
      // Establish baseline if none exists
      this.updateBaseline(patientId, currentMetrics);
      return { type: 'none', confidence: 0, reason: 'Establishing baseline' };
    }

    // 1. Check for Respiratory Distress (Breathlessness)
    // Indicators: More pauses, shorter sentences, potentially higher latency
    if (
      currentMetrics.pausesCount > baseline.pausesCount * 1.5 && 
      currentMetrics.sentenceLength < baseline.sentenceLength * 0.7
    ) {
      return {
        type: 'respiratory_distress',
        confidence: 0.75,
        reason: 'Increased pausing and shorter sentences detected (potential breathlessness)'
      };
    }

    // 2. Check for Cognitive Decline / Confusion
    // Indicators: Significant increase in response latency
    if (currentMetrics.averageResponseLatencyMs > baseline.averageResponseLatencyMs * 2.0) {
      return {
        type: 'cognitive_decline',
        confidence: 0.6,
        reason: 'Significant increase in response time detected'
      };
    }

    // 3. Check for Depression / Withdrawal
    // Indicators: Negative sentiment, potentially slower speech
    if (currentMetrics.sentimentScore < -0.5 && currentMetrics.sentimentScore < baseline.sentimentScore - 0.3) {
      return {
        type: 'depression',
        confidence: 0.65,
        reason: 'Significant negative shift in sentiment detected'
      };
    }

    return { type: 'none', confidence: 0, reason: 'Within baseline parameters' };
  }

  /**
   * Analyze text content for confusion markers
   */
  analyzeTextForConfusion(text: string): boolean {
    const confusionMarkers = [
      "i don't understand",
      "what did you say",
      "i'm confused",
      "i forgot",
      "what was that",
      "can you repeat"
    ];
    
    const lowerText = text.toLowerCase();
    return confusionMarkers.some(marker => lowerText.includes(marker));
  }
}

export const deteriorationDetector = new DeteriorationDetector();

