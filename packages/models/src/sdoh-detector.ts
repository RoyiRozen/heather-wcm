export type SDOHCategory = 'food_access' | 'transportation' | 'housing_stability' | 'financial_strain' | 'social_isolation';

export interface SDOHFlag {
  category: SDOHCategory;
  detectedText: string;
  confidence: number;
  timestamp: Date;
}

const SDOH_KEYWORDS: Record<SDOHCategory, string[]> = {
  food_access: ['hungry', 'no food', 'can\'t afford food', 'empty fridge', 'groceries', 'meal', 'diet'],
  transportation: ['ride', 'bus', 'car', 'drive', 'get to', 'transport', 'taxi', 'uber'],
  housing_stability: ['rent', 'eviction', 'homeless', 'staying with', 'safe', 'heat', 'cold', 'utilities'],
  financial_strain: ['money', 'afford', 'expensive', 'cost', 'pay', 'bill', 'insurance'],
  social_isolation: ['lonely', 'alone', 'no one', 'family', 'friend', 'visit', 'talk to']
};

const PROBING_QUESTIONS: Record<SDOHCategory, string> = {
  food_access: "Are you able to get the healthy food you need for your diet?",
  transportation: "Do you have a reliable way to get to your appointments?",
  housing_stability: "Is your home environment safe and comfortable for you?",
  financial_strain: "Are you having any trouble affording your medications or supplies?",
  social_isolation: "Do you have family or friends nearby who can help you if needed?"
};

export class SDOHDetector {
  
  /**
   * Detect SDOH issues in conversation text
   */
  detectSDOH(text: string): SDOHFlag[] {
    const flags: SDOHFlag[] = [];
    const lowerText = text.toLowerCase();

    for (const [category, keywords] of Object.entries(SDOH_KEYWORDS)) {
      for (const keyword of keywords) {
        if (lowerText.includes(keyword)) {
          // Basic keyword matching
          flags.push({
            category: category as SDOHCategory,
            detectedText: keyword, // In real impl, extract full sentence
            confidence: 0.7,
            timestamp: new Date()
          });
          break; // One flag per category per text chunk
        }
      }
    }
    return flags;
  }

  /**
   * Get a probing question for a suspected SDOH issue
   */
  getProbingQuestion(category: SDOHCategory): string {
    return PROBING_QUESTIONS[category];
  }

  /**
   * Generate a summary of SDOH risks
   */
  generateSummary(flags: SDOHFlag[]): string {
    if (flags.length === 0) return "No SDOH risks identified.";

    const riskCategories = Array.from(new Set(flags.map(f => f.category)));
    const summary = riskCategories.map(cat => {
      const catFlags = flags.filter(f => f.category === cat);
      return `- ${cat.replace('_', ' ')}: ${catFlags.length} mentions`;
    }).join('\n');

    return `Identified Social Determinants of Health Risks:\n${summary}`;
  }
}

export const sdohDetector = new SDOHDetector();

