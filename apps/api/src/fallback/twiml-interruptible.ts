/**
 * TwiML Interruptible Mode
 * Fallback mode using TwiML with <Gather bargeIn="true"> for interruptible prompts
 */

import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('twiml-fallback');

export class TwiMLInterruptibleMode {
  /**
   * Generate TwiML with short, interruptible segments
   * Splits text into 1-2 second segments (roughly 20-40 words)
   */
  generateInterruptiblePrompt(text: string, actionUrl: string, timeout: number = 3): string {
    // Split text into segments
    const segments = this.splitIntoSegments(text, 30); // ~30 words per segment

    logger.info('Generating interruptible TwiML', {
      segmentCount: segments.length,
      textLength: text.length,
      timeout,
    });

    // Use <Gather bargeIn="true"> with short timeout for interruptibility
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" timeout="${timeout}" bargeIn="true" action="${this.escapeXml(actionUrl)}" language="en-US" speechTimeout="auto">
    ${segments.map((seg) => `<Say voice="Polly.Joanna">${this.escapeXml(seg)}</Say>`).join('\n    ')}
  </Gather>
  <Redirect>${this.escapeXml(actionUrl)}</Redirect>
</Response>`;

    return twiml;
  }

  /**
   * Generate simple Say TwiML (non-interruptible)
   */
  generateSayTwiML(text: string): string {
    logger.info('Generating simple Say TwiML', {
      textLength: text.length,
    });

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${this.escapeXml(text)}</Say>
  <Hangup/>
</Response>`;

    return twiml;
  }

  /**
   * Generate TwiML for gathering speech input
   */
  generateGatherTwiML(prompt: string, actionUrl: string, timeout: number = 5): string {
    logger.info('Generating Gather TwiML', {
      promptLength: prompt.length,
      timeout,
    });

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" timeout="${timeout}" action="${this.escapeXml(actionUrl)}" language="en-US" speechTimeout="auto">
    <Say voice="Polly.Joanna">${this.escapeXml(prompt)}</Say>
  </Gather>
  <Say voice="Polly.Joanna">I didn't hear anything. Let me try again.</Say>
  <Redirect>${this.escapeXml(actionUrl)}</Redirect>
</Response>`;

    return twiml;
  }

  /**
   * Generate error TwiML
   */
  generateErrorTwiML(errorMessage?: string): string {
    const message =
      errorMessage || "We're sorry, but we're experiencing technical difficulties. Please try again later.";

    logger.info('Generating error TwiML', { errorMessage: message });

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${this.escapeXml(message)}</Say>
  <Hangup/>
</Response>`;

    return twiml;
  }

  /**
   * Split text into segments based on word count
   */
  private splitIntoSegments(text: string, wordsPerSegment: number): string[] {
    const words = text.split(/\s+/);
    const segments: string[] = [];

    for (let i = 0; i < words.length; i += wordsPerSegment) {
      const segment = words.slice(i, i + wordsPerSegment).join(' ');
      segments.push(segment);
    }

    return segments;
  }

  /**
   * Escape special XML characters
   */
  private escapeXml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /**
   * Check if text is too long and needs to be split
   */
  shouldSplit(text: string, maxWords: number = 40): boolean {
    const wordCount = text.split(/\s+/).length;
    return wordCount > maxWords;
  }
}

// Export singleton instance
export const twimlFallback = new TwiMLInterruptibleMode();

